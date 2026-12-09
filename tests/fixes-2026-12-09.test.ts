import { beforeEach, describe, expect, it, vi } from 'vitest';

// 기관 후원 회원 세션은 쿠키로 읽는다. 테스트에서는 상태를 가진 가짜 쿠키 통을 쓴다(로그인 → 액션이 같은 통을 본다).
const jar = new Map<string, string>();
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)! } : undefined),
    set: (n: string, v: string) => void jar.set(n, v),
    delete: (n: string) => void jar.delete(n),
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ redirect: () => undefined, notFound: () => undefined }));

// 용도별 문서 발급은 저니 엔진과 독립적으로 본다(호출 여부만).
const issued: Array<{ purpose: string; dedupeKey: string; payerId: string }> = [];
vi.mock('@/server/services/purpose-documents', async (orig) => {
  const real = await orig<typeof import('@/server/services/purpose-documents')>();
  return {
    ...real,
    issuePurposeDocument: async (input: { purpose: string; dedupeKey: string; payerId: string }) => {
      const already = issued.some((i) => i.dedupeKey === input.dedupeKey);
      if (!already) issued.push(input);
      return { ok: true, issuedId: `doc-${issued.length}`, link: 'http://localhost/l/x', already, signature: false };
    },
  };
});

import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { encrypt, maskPhone, phoneHash } from '@/lib/crypto';
import { campaignSchema } from '@/lib/fundraising';
import { donationMethodOf, donationMethodLabel } from '@/lib/donation-methods';
import { clearMockOutbox, readMockOutbox } from '@/server/adapters/mt';
import { resetMockPaymentState } from '@/server/adapters/payment';
import { resetDb, seedBasics, seedRegisteredPayer, moPayload, inboundAndPay, setChargeAmount, type Fixture } from './helpers';
import { tplSelectAmount, tplPinRequest } from '@/server/services/mt-templates';
import { calculateFees, resolveFeePolicy } from '@/server/services/settlement';
import {
  DonorMemberError,
  changeDonorPassword,
  confirmDonorPasswordResetOtp,
  donorCookieName,
  getDonorMember,
  issueDonorTempPassword,
  loginDonorMember,
  requestDonorPasswordResetOtp,
} from '@/server/services/donor-members';
import { ensureMemberPayer, memberPayer, MemberFlowError } from '@/server/services/donor-member-flow';
import { memberRecurringCreateAction, memberVolunteerApplyAction, memberVolunteerWithdrawAction } from '@/app/actions/member-flow';
import { confirmStepUp, requestStepUp } from '@/server/services/self-service-stepup';
import { listSupporters } from '@/server/services/supporters';
import { createRecurringDonation, runRecurringDonations } from '@/server/services/recurring';
import { processDomainEvents } from '@/server/services/events';
import { registerDefaultConsumers } from '@/server/services/event-consumers';
import { advanceDueJourneyRuns } from '@/server/services/journeys';
import { approveContent, connectSocialChannel, processContentQueue, requestContent, schedulePublish } from '@/server/services/content';
import { saveCampaign, setCampaignStatus } from '@/server/services/fundraising';
import { sendRelational } from '@/server/services/outbound/coordinator';
import * as tpl from '@/server/services/mt-templates';

/**
 * 2026-12-09 전체 점검 조치 회귀 테스트.
 * 보고서: docs/2026-12-09_전체점검_조치보고서.md
 */

let fx: Fixture;
const DAY = 86_400_000;
const PHONE = '01012345678';
const kst = (d = new Date()) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
const form = (o: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
  return f;
};

async function org() {
  return prisma.merchantProfile.findUniqueOrThrow({ where: { id: fx.merchantId }, select: { id: true, code: true, displayName: true } });
}

async function makeMember(o: { id: string }, input: { email: string; password?: string; phone?: string | null }) {
  const phone = input.phone ?? null;
  return prisma.donorMember.create({
    data: {
      id: newId(), merchantId: o.id, email: input.email, name: '회원', passwordHash: await bcrypt.hash(input.password ?? 'old-password-1', 4), termsAgreedAt: new Date(),
      ...(phone ? { phoneHash: phoneHash(phone), phoneEnc: encrypt(phone), phoneMasked: maskPhone(phone), phoneVerifiedAt: new Date() } : {}),
    },
  });
}

async function secondMerchant() {
  const user = await prisma.user.create({ data: { id: newId(), email: `m2-${newId()}@test.kr`, name: '다른 기관', role: 'MERCHANT' } });
  return prisma.merchantProfile.create({ data: { id: newId(), userId: user.id, code: `GIV-${newId().slice(-4)}`, displayName: '다른 기관', status: 'APPROVED' } });
}

beforeEach(async () => {
  await resetDb();
  jar.clear();
  issued.length = 0;
  clearMockOutbox();
  resetMockPaymentState();
  fx = await seedBasics({ paymentMode: 'CONFIRM_LINK' });
  registerDefaultConsumers();
  await prisma.merchantProfile.update({
    where: { id: fx.merchantId },
    data: { maxAmount: 1_000_000n, fundraisingRegNo: '2026-서울-00999', businessNo: '123-82-00001', representativeName: '김대표', address: '서울', designatedDonee: true, designatedDoneeVerifiedAt: new Date(), orgType: 'WELFARE_CORPORATION' },
  });
  for (const t of ['RECURRING_DEBIT', 'RECEIPT_ISSUANCE', 'VOLUNTEER_PRIVACY'] as const) {
    await prisma.termsVersion.create({ data: { id: newId(), type: t, version: '1.0', title: t, content: 't', required: false, effectiveFrom: new Date('2026-01-01') } });
  }
});

// ===========================================================================
describe('M-1 문자 후원 안내 문구는 후원 용어를 쓴다', () => {
  it('금액 선택 안내 문자: 상품·결제 대신 후원 항목·후원, 고지는 "아직 후원되지 않았습니다"', () => {
    const t = tplSelectAmount({ merchantName: '햇살복지관', link: 'http://x/r/abc', ttlMin: 10, productNames: ['따뜻한 한 끼'] });
    expect(t.text).toContain('햇살복지관 후원을 진행합니다.');
    expect(t.text).toContain('후원 항목과 금액을 고르고');
    expect(t.text).toContain('아직 후원되지 않았습니다.');
    expect(t.text).not.toMatch(/상품|결제를 진행|아직 결제되지/);
    expect(tplPinRequest({ merchantName: '햇살복지관', amount: 5000n, pinUrl: 'http://x/p', ttlMin: 5, mock: true }).text).toContain('아직 후원되지 않았습니다.');
  });

  it('기관이 예전 문구로 적어 둔 본문에는 고지를 두 번 붙이지 않고, 고지가 없으면 새 문구로 붙인다', () => {
    const old = tplSelectAmount({ merchantName: 'A', link: 'http://x', ttlMin: 10, custom: '{사회복지기관} 입니다. 아직 결제되지 않았습니다. 링크에서 골라 주세요' });
    expect(old.text.match(/아직 (결제|후원)되지 않았습니다/g)).toHaveLength(1);
    const plain = tplSelectAmount({ merchantName: 'A', link: 'http://x', ttlMin: 10, custom: '{사회복지기관} 후원 항목: {상품목록}', productNames: ['한 끼'] });
    expect(plain.text).toContain('A 후원 항목: 한 끼');
    expect(plain.text).toContain('아직 후원되지 않았습니다.');
  });

  it('금액 선택 화면은 기본(FEATURE_GOODS 꺼짐)에서 후원 용어만 쓴다', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/r/[token]/select-amount-panel.tsx'), 'utf8');
    const donation = src.slice(src.indexOf(': {', src.indexOf('const T = goods')), src.indexOf('};', src.indexOf('const T = goods')));
    const block = donation.slice(donation.lastIndexOf("title: '후원 항목 선택'"));
    expect(block).toContain("title: '후원 항목 선택'");
    expect(block).not.toMatch(/상품|구매|결제하기|포인트/);
    // 디지털 종류 표시(포인트 등)와 "○○ 지급" 줄은 상품 기능을 켠 환경에서만 그린다.
    expect(src).toContain('goods && p.digitalType');
    expect(src).toContain('goods && p.give');
  });
});

// ===========================================================================
describe('결정 3 — 수수료는 후원자 화면에 없고, 후원방식별로 정할 수 있다', () => {
  it('후원자 계좌 등록·금액 선택·확인 화면 소스에 수수료 표시가 없다', () => {
    const dir = path.join(process.cwd(), 'src/app/r/[token]');
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.tsx'))) {
      const code = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(l)).join('\n');
      expect(code, f).not.toContain('수수료');
      expect(code, f).not.toMatch(/computeFees|feePolicy/);
    }
  });

  it('우선순위: 기관·방식 → 기관·기본 → 전역·방식 → 전역·기본. 방식을 주지 않으면 기본 정책만 본다', async () => {
    const mk = (scope: 'GLOBAL' | 'MERCHANT', donationMethod: string | null, platformFeeRate: string) =>
      prisma.feePolicy.create({ data: { id: newId(), scope, merchantId: scope === 'MERCHANT' ? fx.merchantId : null, donationMethod, pgFeeRate: '0.018', platformFeeRate, effectiveFrom: new Date(Date.now() - 1000) } });
    // 시드: 전역·기본 15%
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'MO' })).platformFee).toBe(1500n);
    await mk('GLOBAL', 'MO', '0.05');
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'MO' })).platformFee).toBe(500n);
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'WEB' })).platformFee).toBe(1500n);
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'RECURRING' })).platformFee).toBe(1500n);
    // 방식을 주지 않는 호출(지급일·화면·연동 API)은 예전과 같이 기본 정책
    expect((await calculateFees(fx.merchantId, 10000n)).platformFee).toBe(1500n);
    expect((await resolveFeePolicy(fx.merchantId))!.donationMethod).toBeNull();
    await mk('MERCHANT', null, '0.10');
    // 기관 개별·기본이 전역·방식보다 먼저다
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'MO' })).platformFee).toBe(1000n);
    await mk('MERCHANT', 'MO', '0.03');
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'MO' })).platformFee).toBe(300n);
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'WEB' })).platformFee).toBe(1000n);
    expect((await resolveFeePolicy(fx.merchantId))!.donationMethod).toBeNull();
    // 모르는 방식 이름은 기본 정책
    expect(donationMethodOf('CARD')).toBeNull();
    expect(donationMethodLabel(null)).toBe('전체(기본)');
    expect((await calculateFees(fx.merchantId, 10000n, { method: 'CARD' })).platformFee).toBe(1000n);
  });

  it('문자 후원 결제의 정산 원장은 문자 후원 요율로, 정기후원 결제는 기본 요율로 기록된다', async () => {
    await prisma.feePolicy.create({ data: { id: newId(), scope: 'GLOBAL', donationMethod: 'MO', pgFeeRate: '0.018', platformFeeRate: '0.05', effectiveFrom: new Date(Date.now() - 1000) } });
    const payer = await seedRegisteredPayer(PHONE);
    setChargeAmount(10000n);
    const paid = await inboundAndPay(moPayload({ from: PHONE, to: fx.moNumber, text: '후원' }), fx.merchantId);
    setChargeAmount(null);
    const moFee = await prisma.settlementLedger.aggregate({ where: { chargeId: paid.chargeId!, entryType: 'PLATFORM_FEE' }, _sum: { amount: true } });
    expect(moFee._sum.amount).toBe(-500n);

    const made = await createRecurringDonation({ payerId: payer.id, merchantId: fx.merchantId, amount: 10000n, dayOfMonth: 10 });
    if (!made.ok) throw new Error(made.message);
    await prisma.recurringDonation.update({ where: { id: made.recurring.id }, data: { nextChargeOn: new Date(`${kst()}T00:00:00Z`), cycleMonth: kst().slice(0, 7) } });
    expect((await runRecurringDonations()).succeeded).toBe(1);
    const rc = await prisma.charge.findFirstOrThrow({ where: { recurringId: made.recurring.id } });
    const recFee = await prisma.settlementLedger.aggregate({ where: { chargeId: rc.id, entryType: 'PLATFORM_FEE' }, _sum: { amount: true } });
    expect(recFee._sum.amount).toBe(-1500n);
  });
});

// ===========================================================================
describe('M-3 기관 후원 회원 비밀번호 변경·찾기·임시 발급', () => {
  it('변경: 지금 비밀번호가 맞아야 하고, 바꾸면 다른 기기 로그인이 끊긴다', async () => {
    const o = await org();
    const m = await makeMember(o, { email: 'a@test.kr' });
    await loginDonorMember(o, 'a@test.kr', 'old-password-1');
    const mine = jar.get(donorCookieName(o.code))!;
    // 다른 기기의 세션
    await prisma.donorSession.create({ data: { id: newId(), memberId: m.id, merchantId: o.id, tokenHash: 'other-device', expiresAt: new Date(Date.now() + DAY) } });
    const viewer = (await getDonorMember(o))!;
    await expect(changeDonorPassword(o, viewer, 'wrong', 'new-password-2')).rejects.toThrow(/맞지 않습니다/);
    await expect(changeDonorPassword(o, viewer, 'old-password-1', 'short')).rejects.toThrow(/8자/);
    await changeDonorPassword(o, viewer, 'old-password-1', 'new-password-2');
    expect((await prisma.donorSession.findUniqueOrThrow({ where: { tokenHash: 'other-device' } })).revokedAt).not.toBeNull();
    expect(jar.get(donorCookieName(o.code))).toBe(mine);
    expect(await getDonorMember(o)).not.toBeNull(); // 지금 기기는 유지
    await expect(loginDonorMember(o, 'a@test.kr', 'old-password-1')).rejects.toThrow(DonorMemberError);
    await loginDonorMember(o, 'a@test.kr', 'new-password-2');
  });

  it('찾기: 이메일과 인증해 둔 번호가 모두 맞을 때만 인증번호가 가고, 맞지 않아도 같은 응답이다', async () => {
    const o = await org();
    const m = await makeMember(o, { email: 'b@test.kr', phone: PHONE });
    await prisma.donorSession.create({ data: { id: newId(), memberId: m.id, merchantId: o.id, tokenHash: 'stale', expiresAt: new Date(Date.now() + DAY) } });
    // 없는 이메일 · 다른 번호 → 문자가 나가지 않고 오류도 없다(회원 여부를 알려 주지 않음)
    expect(await requestDonorPasswordResetOtp(o, 'nobody@test.kr', PHONE)).toEqual({});
    expect(await requestDonorPasswordResetOtp(o, 'b@test.kr', '01099990000')).toEqual({});
    expect(readMockOutbox(10)).toHaveLength(0);
    const sent = await requestDonorPasswordResetOtp(o, 'b@test.kr', PHONE);
    expect(sent.devCode).toMatch(/^\d{6}$/);
    expect(readMockOutbox(10)).toHaveLength(1);
    await expect(confirmDonorPasswordResetOtp(o, 'b@test.kr', sent.devCode === '000000' ? '111111' : '000000', 'brand-new-pw-3')).rejects.toThrow(/일치하지 않습니다/);
    await confirmDonorPasswordResetOtp(o, 'b@test.kr', sent.devCode!, 'brand-new-pw-3');
    expect((await prisma.donorSession.findUniqueOrThrow({ where: { tokenHash: 'stale' } })).revokedAt).not.toBeNull();
    await loginDonorMember(o, 'b@test.kr', 'brand-new-pw-3');
    // 같은 인증번호는 다시 쓸 수 없다
    await expect(confirmDonorPasswordResetOtp(o, 'b@test.kr', sent.devCode!, 'another-pw-4')).rejects.toThrow(DonorMemberError);
  });

  it('찾기: 다른 기관의 같은 이메일 회원은 바뀌지 않는다(기관마다 독립)', async () => {
    const o = await org();
    const other = await secondMerchant();
    await makeMember(o, { email: 'same@test.kr', phone: PHONE });
    const theirs = await makeMember(other, { email: 'same@test.kr', phone: PHONE, password: 'their-password-9' });
    const sent = await requestDonorPasswordResetOtp(o, 'same@test.kr', PHONE);
    await confirmDonorPasswordResetOtp(o, 'same@test.kr', sent.devCode!, 'brand-new-pw-3');
    const after = await prisma.donorMember.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(await bcrypt.compare('their-password-9', after.passwordHash)).toBe(true);
    // 이 기관에서 받은 인증번호로 다른 기관 회원을 바꿀 수 없다
    const again = await requestDonorPasswordResetOtp(o, 'same@test.kr', PHONE);
    await expect(confirmDonorPasswordResetOtp({ id: other.id, code: other.code }, 'same@test.kr', again.devCode!, 'x-password-55')).rejects.toThrow(DonorMemberError);
  });

  it('관리자 임시 비밀번호: 정상 회원만, 발급하면 로그인이 끊기고 그 값으로 로그인된다', async () => {
    const o = await org();
    const m = await makeMember(o, { email: 'c@test.kr' });
    await prisma.donorSession.create({ data: { id: newId(), memberId: m.id, merchantId: o.id, tokenHash: 'before-temp', expiresAt: new Date(Date.now() + DAY) } });
    const r = await issueDonorTempPassword(m.id);
    expect(r.password.length).toBeGreaterThanOrEqual(10);
    expect(r.emailMasked).not.toContain('c@test.kr'.split('@')[0] + '@');
    expect((await prisma.donorSession.findUniqueOrThrow({ where: { tokenHash: 'before-temp' } })).revokedAt).not.toBeNull();
    await loginDonorMember(o, 'c@test.kr', r.password);
    await prisma.donorMember.update({ where: { id: m.id }, data: { status: 'SUSPENDED' } });
    await expect(issueDonorTempPassword(m.id)).rejects.toThrow(/정상 상태/);
  });
});

// ===========================================================================
describe('M-2 기관 후원 회원 화면 안에서 정기후원·자원봉사 신청', () => {
  it('휴대폰 인증 전 회원에게는 후원자를 만들지 않는다. 인증한 회원은 후원자가 없으면 만들어 잇는다', async () => {
    const o = await org();
    const unverified = await makeMember(o, { email: 'u@test.kr' });
    expect(await memberPayer({ id: unverified.id, merchantId: o.id })).toBeNull();
    await expect(ensureMemberPayer({ id: unverified.id, merchantId: o.id })).rejects.toThrow(MemberFlowError);
    const verified = await makeMember(o, { email: 'v@test.kr', phone: '01055556666' });
    expect(await memberPayer({ id: verified.id, merchantId: o.id })).toBeNull();
    const made = await ensureMemberPayer({ id: verified.id, merchantId: o.id });
    const again = await ensureMemberPayer({ id: verified.id, merchantId: o.id });
    expect(again.payerId).toBe(made.payerId);
    expect(made.registered).toBe(false);
    expect(await prisma.payerProfile.count({ where: { phoneHash: phoneHash('01055556666') } })).toBe(1);
    // 다른 기관 회원 id 로는 쓸 수 없다
    const other = await secondMerchant();
    await expect(ensureMemberPayer({ id: verified.id, merchantId: other.id })).rejects.toThrow(MemberFlowError);
  });

  it('자원봉사 신청: 회원 화면에서 그 기관에 접수되고, 다른 기관 신청은 철회할 수 없다', async () => {
    const o = await org();
    await makeMember(o, { email: 'vol@test.kr', phone: '01055556666' });
    const base = { code: o.code, interests: ['돌봄·말벗'], days: ['SAT'], timeSlot: 'WEEKEND', safetyPledge: 'on', agree: 'on' };
    // 로그인 전
    expect((await memberVolunteerApplyAction({ ok: false }, form(base))).message).toMatch(/로그인/);
    await loginDonorMember(o, 'vol@test.kr', 'old-password-1');
    const res = await memberVolunteerApplyAction({ ok: false }, form(base));
    expect(res.ok, res.message).toBe(true);
    expect(res.redirectTo).toBe(`/donate/${o.code}/my/volunteer`);
    const app = await prisma.volunteerApplication.findFirstOrThrow({ where: { merchantId: o.id } });
    const payer = await prisma.payerProfile.findUniqueOrThrow({ where: { phoneHash: phoneHash('01055556666') } });
    expect(app.payerId).toBe(payer.id);
    // 같은 후원자가 다른 기관에 한 신청은 이 기관 회원 화면에서 철회할 수 없다
    const other = await secondMerchant();
    const theirs = await prisma.volunteerApplication.create({ data: { id: newId(), merchantId: other.id, payerId: payer.id, status: 'RECEIVED' } });
    expect((await memberVolunteerWithdrawAction({ ok: false }, form({ code: o.code, id: theirs.id }))).ok).toBe(false);
    expect((await prisma.volunteerApplication.findUniqueOrThrow({ where: { id: theirs.id } })).status).toBe('RECEIVED');
    expect((await memberVolunteerWithdrawAction({ ok: false }, form({ code: o.code, id: app.id }))).ok).toBe(true);
    expect((await prisma.volunteerApplication.findUniqueOrThrow({ where: { id: app.id } })).status).toBe('WITHDRAWN');
  });

  it('정기후원 신청: 휴대폰 재확인 뒤에만, 그 기관 약정으로 만들어진다', async () => {
    const o = await org();
    const payer = await seedRegisteredPayer(PHONE);
    const m = await makeMember(o, { email: 'rec@test.kr', phone: PHONE });
    await loginDonorMember(o, 'rec@test.kr', 'old-password-1');
    const f = () => form({ code: o.code, amount: '20000', dayOfMonth: '15', agree: 'on' });
    const before = await memberRecurringCreateAction({ ok: false }, f());
    expect(before.ok).toBe(false);
    expect(before.needStepUp).toBe(true);
    expect(await prisma.recurringDonation.count()).toBe(0);
    const sent = await requestStepUp({ kind: 'MEMBER', memberId: m.id });
    await confirmStepUp({ kind: 'MEMBER', memberId: m.id }, sent.devCode!);
    // 동의 체크가 없으면 거절
    expect((await memberRecurringCreateAction({ ok: false }, form({ code: o.code, amount: '20000', dayOfMonth: '15' }))).ok).toBe(false);
    const res = await memberRecurringCreateAction({ ok: false }, f());
    expect(res.ok, res.message).toBe(true);
    expect(res.redirectTo).toBe(`/donate/${o.code}/my/recurring`);
    const r = await prisma.recurringDonation.findFirstOrThrow();
    expect([r.payerId, r.merchantId, r.amount, r.dayOfMonth, r.status]).toEqual([payer.id, o.id, 20000n, 15, 'ACTIVE']);
    // 같은 기관에 한 번 더는 기존 규칙대로 거절
    expect((await memberRecurringCreateAction({ ok: false }, f())).ok).toBe(false);
  });

  it('결제수단이 없는 회원은 정기후원을 만들 수 없다', async () => {
    const o = await org();
    const m = await makeMember(o, { email: 'nopay@test.kr', phone: '01077778888' });
    await ensureMemberPayer({ id: m.id, merchantId: o.id });
    await loginDonorMember(o, 'nopay@test.kr', 'old-password-1');
    const sent = await requestStepUp({ kind: 'MEMBER', memberId: m.id });
    await confirmStepUp({ kind: 'MEMBER', memberId: m.id }, sent.devCode!);
    const res = await memberRecurringCreateAction({ ok: false }, form({ code: o.code, amount: '20000', dayOfMonth: '15', agree: 'on' }));
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/결제수단/);
  });

  it('L-6 구성원 명단: 가입만 한 회원은 회원 행으로, 후원한 회원은 후원자 행에 회원 표시로 보인다', async () => {
    const o = await org();
    await makeMember(o, { email: 'only@test.kr' }); // 휴대폰 인증 전
    await makeMember(o, { email: 'donor@test.kr', phone: PHONE });
    const other = await secondMerchant();
    await makeMember(other, { email: 'elsewhere@test.kr' });
    let rows = await listSupporters(o.id);
    expect(rows.filter((r) => r.role === 'MEMBER')).toHaveLength(2);
    expect(rows.every((r) => r.role !== 'MEMBER' || (r.payerId === null && r.segments.includes('member_only')))).toBe(true);
    // 인증한 회원이 후원하면 회원 행이 아니라 후원자 행 하나로 합쳐진다
    const payer = await seedRegisteredPayer(PHONE);
    setChargeAmount(10000n);
    await inboundAndPay(moPayload({ from: PHONE, to: fx.moNumber, text: '후원' }), fx.merchantId);
    setChargeAmount(null);
    rows = await listSupporters(o.id);
    expect(rows.filter((r) => r.role === 'MEMBER')).toHaveLength(1);
    const donorRow = rows.find((r) => r.payerId === payer.id)!;
    expect([donorRow.role, donorRow.member]).toEqual(['DONOR', true]);
    // 다른 기관 회원은 섞이지 않는다
    expect((await listSupporters(other.id)).filter((r) => r.role === 'MEMBER')).toHaveLength(1);
  });
});

// ===========================================================================
describe('M-4 정지된 기관의 예약 게시·자동 안내', () => {
  const suspend = () => prisma.merchantProfile.update({ where: { id: fx.merchantId }, data: { status: 'SUSPENDED', suspendedAt: new Date() } });

  it('예약된 SNS 게시는 올리지 않고 실패로 닫는다. 승인 상태면 예전처럼 올린다', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const c = await saveCampaign(fx.merchantId, campaignSchema.parse({ code: 'KIMJANG', title: '김장 나눔', summary: '홀몸 어르신 김장 나눔', story: '올겨울 300가구에 김장김치를 전합니다. 함께해 주세요.', beneficiary: '홀몸 어르신 300가구', usagePlan: '김장 재료비와 배송비', goalAmount: 3000000, startsOn: today, endsOn: '2099-12-31' }));
    await setCampaignStatus(fx.merchantId, c.id, 'ACTIVE');
    await connectSocialChannel(fx.merchantId, 'INSTAGRAM', '@t', fx.merchantUserId);
    const mk = async () => {
      const item = await requestContent({ merchantId: fx.merchantId, campaignId: c.id, kind: 'IMAGE_SQUARE', userId: fx.merchantUserId });
      await approveContent(fx.merchantId, item.id, fx.merchantUserId);
      await schedulePublish(fx.merchantId, item.id, ['INSTAGRAM'], new Date(Date.now() - 1000));
      return item;
    };
    const ok = await mk();
    expect((await processContentQueue()).published).toBe(1);
    expect((await prisma.contentPublish.findFirstOrThrow({ where: { itemId: ok.id } })).status).toBe('PUBLISHED');

    const held = await mk();
    await suspend();
    const q = await processContentQueue();
    expect(q.published).toBe(0);
    const pub = await prisma.contentPublish.findFirstOrThrow({ where: { itemId: held.id } });
    expect(pub.status).toBe('FAILED');
    expect(pub.error).toContain('승인 상태가 아니어서');
    // 다시 돌려도 올라가지 않는다(재시도 없음)
    expect((await processContentQueue()).published).toBe(0);
  });

  it('진행 중이던 자동 안내(저니)는 멈추고 문자가 나가지 않는다', async () => {
    await seedRegisteredPayer(PHONE);
    setChargeAmount(10000n);
    await inboundAndPay(moPayload({ from: PHONE, to: fx.moNumber, text: '후원' }), fx.merchantId);
    setChargeAmount(null);
    await processDomainEvents();
    clearMockOutbox();
    await suspend();
    await advanceDueJourneyRuns({ now: new Date(Date.now() + DAY + 60_000) });
    const run = await prisma.journeyRun.findFirstOrThrow({ where: { journeyKey: 'donation-thanks' }, include: { logs: true } });
    expect(run.status).toBe('STOPPED');
    expect(run.logs.some((l) => l.stepKey === 'receipt-info' && l.sent)).toBe(false);
    expect(readMockOutbox(10).some((m) => m.template === 'RECEIPT_INFO_REQUEST')).toBe(false);
  });

  it('발송 대기열에 쌓여 있던 안내도 보내지 않는다', async () => {
    const payer = await seedRegisteredPayer(PHONE);
    await prisma.payerMerchantLink.create({ data: { id: newId(), payerId: payer.id, merchantId: fx.merchantId } });
    await suspend();
    clearMockOutbox();
    // 한낮(야간 보류 없음)에, 연결된 원천이 없는 안내를 쌓는다 → 받는 쪽 확인에서 기관 상태로 걸러져야 한다.
    const noon = new Date(`${kst()}T03:00:00Z`);
    const r = await sendRelational({
      merchantId: fx.merchantId, payerId: payer.id, kind: 'RECEIPT_INFO',
      template: tpl.tplReceiptInfoRequest({ merchantName: '테스트', link: 'http://localhost/my/receipts' }),
      sendKey: `audit:${newId()}`, source: 'notice', precounted: true, now: noon,
    });
    expect(r.mode).toBe('skipped');
    expect(readMockOutbox(10)).toHaveLength(0);
    const rows = await prisma.outboundQueue.findMany({ where: { merchantId: fx.merchantId } });
    expect(rows.map((x) => [x.status, x.lastReason])).toEqual([['SKIPPED', '기관이 승인 상태가 아님']]);
  });
});

// ===========================================================================
describe('L-3 차단 관계의 정기 약정은 실패가 아니라 건너뜀', () => {
  async function due() {
    const payer = await seedRegisteredPayer(PHONE);
    const made = await createRecurringDonation({ payerId: payer.id, merchantId: fx.merchantId, amount: 10000n, dayOfMonth: 10 });
    if (!made.ok) throw new Error(made.message);
    await prisma.recurringDonation.update({ where: { id: made.recurring.id }, data: { nextChargeOn: new Date(`${kst()}T00:00:00Z`), cycleMonth: kst().slice(0, 7) } });
    clearMockOutbox();
    return { payer, id: made.recurring.id };
  }
  async function expectSkipped(id: string) {
    const r = await runRecurringDonations();
    expect([r.succeeded, r.failed, r.skipped]).toEqual([0, 0, 1]);
    expect(await prisma.charge.count({ where: { recurringId: id } })).toBe(0); // 결제 건을 만들지 않는다
    const row = await prisma.recurringDonation.findUniqueOrThrow({ where: { id } });
    expect([row.status, row.failCount]).toEqual(['ACTIVE', 0]);
    expect(row.cycleMonth > kst().slice(0, 7)).toBe(true); // 다음 주기로
    expect((await prisma.recurringRun.findFirstOrThrow({ where: { recurringId: id } })).reason).toBe('차단 관계');
    expect(readMockOutbox(10).some((m) => /RECURRING_FAILED|RECURRING_SUSPENDED/.test(m.template ?? ''))).toBe(false);
  }
  it('후원자가 기관을 차단', async () => {
    const { payer, id } = await due();
    await prisma.payerMerchantLink.upsert({ where: { payerId_merchantId: { payerId: payer.id, merchantId: fx.merchantId } }, create: { id: newId(), payerId: payer.id, merchantId: fx.merchantId, payerBlockedAt: new Date() }, update: { payerBlockedAt: new Date() } });
    await expectSkipped(id);
  });
  it('기관이 후원자를 차단', async () => {
    const { payer, id } = await due();
    await prisma.blockedPayer.create({ data: { id: newId(), merchantId: fx.merchantId, payerId: payer.id, reason: 't' } });
    await expectSkipped(id);
  });
  it('관리자가 후원자를 이용 제한', async () => {
    const { payer, id } = await due();
    await prisma.payerProfile.update({ where: { id: payer.id }, data: { blockedAt: new Date(), blockedReason: 't' } });
    await expectSkipped(id);
  });
  it('차단이 없으면 예전처럼 출금된다', async () => {
    const { id } = await due();
    expect((await runRecurringDonations()).succeeded).toBe(1);
    expect(await prisma.charge.count({ where: { recurringId: id } })).toBe(1);
  });
});

// ===========================================================================
describe('L-4 첫 후원 감사장은 이벤트 처리가 밀려도 첫 후원에 나간다', () => {
  it('두 번 후원한 뒤 한꺼번에 처리해도 첫 후원에는 감사장, 두 번째는 건너뜀', async () => {
    await seedRegisteredPayer(PHONE);
    for (const text of ['첫 후원', '두 번째']) {
      setChargeAmount(10000n); // 감사장 기준 금액(5만원) 미만
      await inboundAndPay(moPayload({ from: PHONE, to: fx.moNumber, text }), fx.merchantId);
      setChargeAmount(null);
      await new Promise((r) => setTimeout(r, 15));
    }
    await processDomainEvents(); // 배치가 꺼져 있다가 한꺼번에 처리
    expect(issued.filter((i) => i.purpose === 'THANKS_LETTER')).toHaveLength(1);
    const charges = await prisma.charge.findMany({ where: { merchantId: fx.merchantId }, orderBy: { paidAt: 'asc' }, select: { id: true } });
    const runs = await prisma.journeyRun.findMany({ where: { journeyKey: 'donation-thanks' }, include: { logs: true } });
    const outcomeOf = (chargeId: string) => runs.find((r) => (r.context as { chargeId?: string }).chargeId === chargeId)!.logs.find((l) => l.stepKey === 'thanks-letter')!.outcome;
    expect(outcomeOf(charges[0]!.id)).toBe('DONE');
    expect(outcomeOf(charges[1]!.id)).toBe('SKIPPED');
  });
});
