import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('server-only', () => ({}));

import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { encrypt, maskPhone, phoneHash } from '@/lib/crypto';
import { AdminPermission, ConsentType } from '@/generated/prisma/enums';
import { adminPermissionLabel, consentTypeLabel } from '@/lib/labels';
import { checkPayerName } from '@/lib/payer-name';
import { resetDb, seedBasics, seedRegisteredPayer, moPayload, inboundAndPay, type Fixture } from './helpers';
import { createRecurringDonation } from '@/server/services/recurring';
import { donorRelation, listSupporters } from '@/server/services/supporters';
import { aiDraftAvailability } from '@/server/services/ai-drafts';
import { notificationSettings, relatedMerchantsWithoutLink, setNoticeOptOut } from '@/server/services/donor-preferences';
import { clearMockOutbox } from '@/server/adapters/mt';
import { resetMockPaymentState } from '@/server/adapters/payment';

/**
 * 2026-12-10 전체 점검 조치 회귀 테스트. 보고서: docs/2026-12-10_전체점검_조치보고서.md
 */

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

async function barePayer(phone: string) {
  return prisma.payerProfile.create({
    data: { id: newId(), phoneHash: phoneHash(phone), phoneEnc: encrypt(phone), phoneMasked: maskPhone(phone), ageVerified: true, onboardingStatus: 'REGISTERED', registeredAt: new Date() },
  });
}

describe('A-1: 명단에 보이는 후원자는 상세가 열린다 (donorRelation)', () => {
  let fx: Fixture;
  beforeEach(async () => {
    await resetDb();
    clearMockOutbox();
    resetMockPaymentState();
    fx = await seedBasics();
    await prisma.termsVersion.create({
      data: { id: newId(), type: 'RECURRING_DEBIT', version: '1.0', title: '정기후원 자동 출금 동의', content: '테스트 약관', required: true, effectiveFrom: new Date('2026-01-01') },
    });
  });

  it('정기 약정만 한 후원자(결제 연결 행 없음)도 이어진 후원자로 본다', async () => {
    const payer = await seedRegisteredPayer('01055550001');
    const made = await createRecurringDonation({ payerId: payer.id, merchantId: fx.merchantId, amount: 10000n, dayOfMonth: 10 });
    if (!made.ok) throw new Error(made.message);
    // 전제: 결제 연결 행은 결제 성공·계좌 등록 때만 생긴다.
    expect(await prisma.payerMerchantLink.count({ where: { payerId: payer.id, merchantId: fx.merchantId } })).toBe(0);

    const rows = await listSupporters(fx.merchantId);
    expect(rows.some((r) => r.payerId === payer.id)).toBe(true);
    const rel = await donorRelation(fx.merchantId, payer.id);
    expect(rel).not.toBeNull();
    expect(rel!.noticeOptOutAt).toBeNull();
  });

  it('아무 기록이 없는 후원자·다른 기관 후원자는 열리지 않는다', async () => {
    const stranger = await barePayer('01055550002');
    expect(await donorRelation(fx.merchantId, stranger.id)).toBeNull();

    // 다른 기관에만 약정이 있는 후원자
    const user = await prisma.user.create({ data: { id: newId(), email: `m-${newId()}@test.kr`, name: '다른기관', role: 'MERCHANT' } });
    const other = await prisma.merchantProfile.create({ data: { id: newId(), userId: user.id, code: `GIV-${newId().slice(-4)}`, displayName: '다른기관', status: 'APPROVED' } });
    const payer = await seedRegisteredPayer('01055550003');
    const made = await createRecurringDonation({ payerId: payer.id, merchantId: other.id, amount: 10000n, dayOfMonth: 10 });
    if (!made.ok) throw new Error(made.message);
    expect(await donorRelation(other.id, payer.id)).not.toBeNull();
    expect(await donorRelation(fx.merchantId, payer.id)).toBeNull();
  });

  it('결제한 후원자는 결제 연결의 수신 거부 값을 그대로 돌려준다', async () => {
    const payer = await seedRegisteredPayer(fx.payerPhone);
    await inboundAndPay(moPayload({ to: fx.moNumber, from: fx.payerPhone, text: '응원합니다' }), fx.merchantId);
    const optOut = new Date();
    await prisma.payerMerchantLink.update({ where: { payerId_merchantId: { payerId: payer.id, merchantId: fx.merchantId } }, data: { noticeOptOutAt: optOut } });
    const rel = await donorRelation(fx.merchantId, payer.id);
    expect(rel?.noticeOptOutAt?.getTime()).toBe(optOut.getTime());
    expect(rel!.since.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('병합된 후원자는 원본 쪽 기록으로도 열린다', async () => {
    const source = await seedRegisteredPayer('01055550004');
    const target = await barePayer('01055550005');
    const made = await createRecurringDonation({ payerId: source.id, merchantId: fx.merchantId, amount: 10000n, dayOfMonth: 10 });
    if (!made.ok) throw new Error(made.message);
    expect(await donorRelation(fx.merchantId, target.id)).toBeNull();
    await prisma.payerProfile.update({ where: { id: source.id }, data: { mergedIntoId: target.id } });
    expect(await donorRelation(fx.merchantId, target.id)).not.toBeNull();
  });

  it('후원자 상세 화면은 결제 연결 행이 아니라 donorRelation 으로 연다', () => {
    const src = read('src/app/studio/donors/[payerId]/page.tsx');
    expect(src).toContain('donorRelation(merchantId, payerId)');
    expect(src).not.toMatch(/payerMerchantLink\.findUnique/);
  });
});

describe('A-2: 성공 뒤 이동은 응답을 받은 자리에서 예약한다', () => {
  const FORMS = [
    'src/components/studio/action-form.tsx',
    'src/components/my/donor-action-form.tsx',
    'src/components/self-service/self-service-forms.tsx',
    'src/components/studio/campaign-wizard.tsx',
  ];

  it('이동하는 폼은 모두 useRedirectingAction 을 쓰고, useEffect 타이머로 이동하지 않는다', () => {
    for (const f of FORMS) {
      const src = read(f);
      expect(src, f).toContain('useRedirectingAction(');
      // 폼의 useEffect 에서 router.push 를 예약하면 폼이 사라지는 화면에서 이동이 취소된다.
      expect(src, f).not.toMatch(/setTimeout\(\(\) => router\.push\(/);
    }
  });

  it('공용 훅은 정리 함수로 이동을 취소하지 않는다', () => {
    const src = read('src/components/ui/use-redirecting-action.ts').replace(/\/\*[\s\S]*?\*\//g, '');
    // 2026-12-17: 기다리는 사이 다른 화면으로 옮겼으면 끌어오지 않도록 경로 확인이 더해졌다(취소가 아니라 조건부 이동).
    expect(src).toMatch(/window\.setTimeout\(\(\) => \{\s*if \(window\.location\.pathname === from\) router\.push\(to\);\s*\}, delayMs\)/);
    expect(src).not.toContain('clearTimeout');
    expect(src).not.toContain('useEffect');
  });
});

describe('A-3: 화면에 코드값을 그대로 내보내지 않는다', () => {
  it('동의 종류·관리자 권한 이름이 모든 값에 있다', () => {
    for (const t of Object.values(ConsentType)) expect(consentTypeLabel[t], t).toBeTruthy();
    for (const p of Object.values(AdminPermission)) expect(adminPermissionLabel[p], p).toBeTruthy();
  });

  it('관리자 화면은 이름으로 보여 준다', () => {
    expect(read('src/app/admin/payers/[id]/page.tsx')).toContain('consentTypeLabel[c.type]');
    expect(read('src/app/admin/users/page.tsx')).toContain('adminPermissionLabel[u.adminProfile.permission]');
    expect(read('src/app/admin/fundraising/page.tsx')).toContain('ORG_TYPE_LABEL[o.orgType]');
  });

  it('기관 화면에 환경변수 이름·내부 코드를 적지 않는다', () => {
    const settings = read('src/app/studio/settings/page.tsx');
    expect(settings).not.toContain('(CONFIRM_LINK)');
    expect(settings).not.toContain('(DIRECT_TRIGGER)');
    expect(read('src/server/adapters/sns/platforms.ts')).not.toContain('SELF_ONLY)');
    expect(read('src/app/studio/charges/[id]/page.tsx')).toContain('MT_TEMPLATE_META[m.templateCode as MtTemplateCode]');
    // mock 공급자일 때 기관에 보이는 안내
    const mock = aiDraftAvailability({ info: () => ({ mode: 'mock', provider: 'mock', model: 'mock', missingCredentials: [] }) } as never);
    expect(mock.available).toBe(false);
    expect(mock.message).toBe('AI 공급자 연결 후 사용할 수 있습니다.');
    expect(mock.message).not.toContain('LLM_PROVIDER');
  });
});

describe('A-4: 후원자 화면 용어', () => {
  it('표시 이름 검사 문구는 "닉네임" 을 쓰지 않는다', () => {
    const long = checkPayerName('가'.repeat(40));
    expect(long.ok).toBe(false);
    expect(long.message).toContain('표시 이름');
    expect(long.message).not.toContain('닉네임');
    const link = checkPayerName('http://a.kr');
    expect(link.ok).toBe(false);
    expect(link.message).not.toContain('닉네임');
  });

  it('후원자 화면(마이페이지·확인 화면)에 "결제 금액·결제 한도·결제 차단·닉네임" 이 남지 않는다', () => {
    const files = [
      'src/app/my/page.tsx',
      'src/app/my/account/page.tsx',
      'src/app/my/limits/page.tsx',
      'src/app/my/blocks/page.tsx',
      'src/app/r/[token]/confirm-panel.tsx',
      'src/components/my/nickname-form.tsx',
    ];
    for (const f of files) {
      // 주석은 빼고 본다.
      const src = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const word of ['결제 금액', '결제 한도', '결제 차단', '누적 결제', '결제 일시', '닉네임']) expect(src.includes(word), `${f}: ${word}`).toBe(false);
    }
  });
});

describe('A-5: 현물 영수증 발급은 관계를 차례로 읽는다', () => {
  it('트랜잭션 안에서 형제 관계 3개 이상을 include 로 한꺼번에 읽지 않는다', () => {
    const src = read('src/server/services/bazaar.ts');
    const start = src.indexOf('async function issueInKindReceiptTx');
    const body = src.slice(start, src.indexOf('async function nextTrackingNumber', start));
    expect(body).not.toMatch(/donor: true, merchant: true, inbound: true/);
    expect(body).toContain('tx.inKindItem.findMany');
    expect(body).toContain('tx.inKindInbound.findUnique');
  });
});

describe('A-6: 결제 연결 행이 없는 기관도 수신 설정을 바꿀 수 있다', () => {
  let fx: Fixture;
  beforeEach(async () => {
    await resetDb();
    clearMockOutbox();
    resetMockPaymentState();
    fx = await seedBasics();
    await prisma.termsVersion.create({
      data: { id: newId(), type: 'RECURRING_DEBIT', version: '1.0', title: '정기후원 자동 출금 동의', content: '테스트 약관', required: true, effectiveFrom: new Date('2026-01-01') },
    });
  });

  it('정기 약정만 한 기관이 알림 설정에 보이고, 수신 거부를 저장하면 연결 행이 생긴다', async () => {
    const payer = await seedRegisteredPayer('01055550011');
    const made = await createRecurringDonation({ payerId: payer.id, merchantId: fx.merchantId, amount: 10000n, dayOfMonth: 10 });
    if (!made.ok) throw new Error(made.message);
    expect(await prisma.payerMerchantLink.count({ where: { payerId: payer.id } })).toBe(0);

    const before = await notificationSettings(payer.id);
    expect(before.merchants).toHaveLength(1);
    expect(before.merchants[0]).toMatchObject({ merchantId: fx.merchantId, noticeOptOut: false, marketingAgreed: false });
    // 보기만 해서는 행을 만들지 않는다.
    expect(await prisma.payerMerchantLink.count({ where: { payerId: payer.id } })).toBe(0);

    expect(await setNoticeOptOut(payer.id, fx.merchantId, true)).toBe(true);
    const link = await prisma.payerMerchantLink.findUnique({ where: { payerId_merchantId: { payerId: payer.id, merchantId: fx.merchantId } } });
    expect(link?.noticeOptOutAt).toBeInstanceOf(Date);
    const after = await notificationSettings(payer.id);
    expect(after.merchants).toHaveLength(1);
    expect(after.merchants[0]!.noticeOptOut).toBe(true);
    expect(await relatedMerchantsWithoutLink(payer.id)).toHaveLength(0);

    // 다시 받기
    expect(await setNoticeOptOut(payer.id, fx.merchantId, false)).toBe(true);
    expect((await notificationSettings(payer.id)).merchants[0]!.noticeOptOut).toBe(false);
    expect(await prisma.payerMerchantLink.count({ where: { payerId: payer.id } })).toBe(1);
  });

  it('아무 관계가 없는 기관에는 연결 행을 만들지 않는다', async () => {
    const payer = await seedRegisteredPayer('01055550012');
    expect(await setNoticeOptOut(payer.id, fx.merchantId, true)).toBe(false);
    expect(await prisma.payerMerchantLink.count({ where: { payerId: payer.id } })).toBe(0);
    // 해지한 약정만 있는 기관도 마찬가지
    const made = await createRecurringDonation({ payerId: payer.id, merchantId: fx.merchantId, amount: 10000n, dayOfMonth: 10 });
    if (!made.ok) throw new Error(made.message);
    await prisma.recurringDonation.update({ where: { id: made.recurring.id }, data: { status: 'CANCELED' } });
    expect(await relatedMerchantsWithoutLink(payer.id)).toHaveLength(0);
    expect(await setNoticeOptOut(payer.id, fx.merchantId, true)).toBe(false);
  });

  it('수신 설정 액션들은 같은 기준을 쓴다', () => {
    expect(read('src/app/actions/volunteer.ts')).toContain('setNoticeOptOut(ctx.payerId, merchantId, optOut)');
    expect(read('src/app/actions/marketing-consent.ts')).toContain('relatedMerchantsWithoutLink(payer.id, merchantId)');
    expect(read('src/app/actions/self-service.ts')).toContain('relatedMerchantsWithoutLink(r.scope.payerId, merchantId)');
    expect(read('src/app/my/agreements/page.tsx')).toContain('notificationSettings(payerId)');
  });
});
