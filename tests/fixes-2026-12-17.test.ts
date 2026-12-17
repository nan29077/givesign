import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { encrypt } from '@/lib/crypto';
import { env, providerValueProblems, bootWarnings, PROVIDER_VALUES } from '@/lib/env';
import { kstYear } from '@/lib/datetime';
import { inboundAndPay, moPayload, lastSelectAmountToken, resetDb, seedBasics, seedRegisteredPayer, type Fixture } from './helpers';
import { hectoRegistrationCallbackUrl, parseHectoRegistrationReturn, HECTO_REGISTRATION_RETURN_PATH } from '@/server/adapters/payment/hecto';
import { GET as hectoReturnGet, POST as hectoReturnPost } from '@/app/api/payments/hecto/return/route';
import { resetMockPayoutState } from '@/server/adapters/payout';
import { runMerchantPayout, retryPayout, MANUAL_PAYOUT_REASON } from '@/server/services/auto-settlement';
import { getSocialAdapter, kakaoAuthAdapter, naverAuthAdapter, SocialNotConfiguredError } from '@/server/adapters/social';
import { GET as unifiedSocialStart } from '@/app/api/auth/social/[provider]/route';
import { identityReturnUrl, startIdentityVerification } from '@/server/services/identity';
import { GET as identityReturnGet } from '@/app/api/identity/return/route';
import { handleMoInbound } from '@/server/services/charge-flow';
import { mockMoAdapter } from '@/server/adapters/mo';
import { confirmChargeAmount } from '@/server/services/charge-select';
import { cardReturnSignature, cardReturnUrl, completeCardReturn } from '@/server/services/card-payment';
import { GET as cardReturnGet } from '@/app/api/payments/card/return/route';
import { coalesceWaitMs } from '@/server/services/outbound/coordinator';
import { integrationReadiness } from '@/server/services/integration-readiness';

/**
 * 2026-12-17 전체 점검 조치 회귀 테스트(외부 API 연동 기반 중심). 보고서: docs/2026-12-17_전체점검_조치보고서.md
 */

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const ENV_KEYS = [
  'PAYOUT_PROVIDER', 'ESIGN_PROVIDER', 'MO_PROVIDER', 'STORAGE_DRIVER', 'CARD_PAYMENT_ENABLED', 'CARD_PROVIDER',
  'OUTBOUND_COALESCE_MINUTES', 'IDENTITY_PROVIDER',
];
const saved: Record<string, string | undefined> = {};
let fx: Fixture;

beforeEach(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  await resetDb();
  resetMockPayoutState();
  fx = await seedBasics({ paymentMode: 'CONFIRM_LINK' });
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  (env.payout as { provider: string }).provider = 'mock';
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
describe('F-1 헥토 계좌 등록 결제창 복귀', () => {
  it('복귀 주소는 서버 처리기 + 링크 토큰·등록번호 쿼리(HECTO_CALLBACK_URL 비면 APP_BASE_URL 기준)', () => {
    const u = new URL(hectoRegistrationCallbackUrl({ linkToken: 'tok_abcdefghijklmnop', registrationId: '01JREGISTRATION000' }, 'http://x/r/t/complete'));
    expect(`${u.origin}${u.pathname}`).toBe(`${env.baseUrl}${HECTO_REGISTRATION_RETURN_PATH}`);
    expect(u.searchParams.get('t')).toBe('tok_abcdefghijklmnop');
    expect(u.searchParams.get('rid')).toBe('01JREGISTRATION000');
  });

  it('결제창 값 해석: 인증번호가 있고 실패 코드가 없으면 진행, 없거나 실패 코드면 실패', () => {
    expect(parseHectoRegistrationReturn({ authNo: 'A1' })).toMatchObject({ authNo: 'A1', failed: false });
    expect(parseHectoRegistrationReturn({ outAuthNo: 'A2', outRsltCd: '0000' })).toMatchObject({ authNo: 'A2', failed: false });
    expect(parseHectoRegistrationReturn({ outAuthNo: 'A3', outRsltCd: 'E101', outRsltMsg: '잔액' })).toMatchObject({ failed: true, code: 'E101', message: '잔액' });
    expect(parseHectoRegistrationReturn({})).toMatchObject({ authNo: null, failed: true });
  });

  it('POST 폼 복귀 → 등록 결과 화면으로 303 (인증번호 전달), 실패면 fail=1, 토큰이 없으면 첫 화면', async () => {
    const tok = 'abcdefghijklmnopqrstuv';
    const rid = '01JREGISTRATION000';
    const ok = await hectoReturnPost(new Request(`${env.baseUrl}/api/payments/hecto/return?t=${tok}&rid=${rid}`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'authNo=AUTH123&outRsltCd=0000',
    }));
    expect(ok.status).toBe(303);
    const loc = new URL(ok.headers.get('location')!);
    expect(loc.pathname).toBe(`/r/${tok}/complete`);
    expect(loc.searchParams.get('registrationId')).toBe(rid);
    expect(loc.searchParams.get('authNo')).toBe('AUTH123');

    const fail = await hectoReturnGet(new Request(`${env.baseUrl}/api/payments/hecto/return?t=${tok}&rid=${rid}&outRsltCd=E1&outRsltMsg=x`));
    const floc = new URL(fail.headers.get('location')!);
    expect(floc.searchParams.get('fail')).toBe('1');
    expect(floc.searchParams.get('code')).toBe('E1');

    const bad = await hectoReturnGet(new Request(`${env.baseUrl}/api/payments/hecto/return?t=../x&rid=${rid}&authNo=1`));
    expect(new URL(bad.headers.get('location')!).pathname).toBe('/');
  });

  it('등록 결과 화면이 인증번호를 빌키 발급 재료로 넘기고, 시작 코드가 없는 경로(/api/payments/notify)를 쓰지 않는다', () => {
    expect(read('src/app/r/[token]/complete/page.tsx')).toContain('...(authNo ? { authNo } : {})');
    const reg = read('src/server/services/payer-registration.ts');
    expect(reg).not.toContain('notifyUrl: `${env.baseUrl}/api/payments/notify`');
    expect(reg).toContain('callbackParams: { linkToken: input.token, registrationId: registration.id }');
  });
});

// ---------------------------------------------------------------------------
describe('F-2 지급대행 계약 전 수동 지급 · 미구현 공급자', () => {
  async function fundAndAccount() {
    await seedRegisteredPayer(fx.payerPhone);
    for (let i = 0; i < 2; i += 1) await inboundAndPay(moPayload({ to: fx.moNumber, messageId: `F2-${i}-${newId()}` }), fx.merchantId);
    await prisma.charge.updateMany({ where: { merchantId: fx.merchantId, paidAt: { not: null } }, data: { paidAt: new Date(Date.now() - 30 * 86_400_000) } });
    const acct = {
      bankCode: '004', bankName: 'KB국민은행', accountEnc: encrypt('11122233344'), accountTail4: '3344',
      holderNameEnc: encrypt('김기관'), holderMasked: '김*관', verified: true, verifiedAt: new Date(),
    };
    await prisma.settlementAccount.upsert({ where: { merchantId: fx.merchantId }, create: { id: newId(), merchantId: fx.merchantId, ...acct }, update: acct });
    expect(await prisma.charge.count({ where: { merchantId: fx.merchantId, paidAt: { not: null } } })).toBe(2);
  }

  it('manual: 자동 지급은 회차를 만들지 않고 건너뛴다, 재시도도 하지 않는다', async () => {
    await fundAndAccount();
    (env.payout as { provider: string }).provider = 'manual';
    const r = await runMerchantPayout(fx.merchantId);
    expect(r.status).toBe('SKIPPED');
    expect(r.reason).toBe(MANUAL_PAYOUT_REASON);
    expect(await prisma.settlementRequest.count()).toBe(0);
    expect(await prisma.charge.count({ where: { settlementRequestId: { not: null } } })).toBe(0);
    const retry = await retryPayout('anything');
    expect(retry.ok).toBe(false);
  });

  it('구현되지 않은 공급자: 회차·결제 건 묶음을 만들기 전에 실패한다(승인된 고아 회차가 남지 않는다)', async () => {
    await fundAndAccount();
    (env.payout as { provider: string }).provider = 'kftc';
    const r = await runMerchantPayout(fx.merchantId);
    expect(r.status).toBe('FAILED');
    expect(await prisma.settlementRequest.count()).toBe(0);
    expect(await prisma.charge.count({ where: { settlementRequestId: { not: null } } })).toBe(0);
    expect(await prisma.idempotencyKey.count({ where: { scope: 'payout' } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('F-3 공급자 값 점검', () => {
  it('기본값은 문제 없음, 미구현·오타는 문제로 올라오고 운영이 아니면 부팅 경고에 남는다', () => {
    expect(providerValueProblems()).toEqual([]);
    process.env.PAYOUT_PROVIDER = 'kftc';
    process.env.ESIGN_PROVIDER = 'modusign';
    process.env.MO_PROVIDER = 'mtonnet';
    const p = providerValueProblems();
    expect(p.find((x) => x.startsWith('PAYOUT_PROVIDER=kftc'))).toContain('아직 구현되지 않았습니다');
    expect(p.find((x) => x.startsWith('ESIGN_PROVIDER=modusign'))).toContain('아직 구현되지 않았습니다');
    expect(p.find((x) => x.startsWith('MO_PROVIDER=mtonnet'))).toContain('알 수 없는 값');
    expect(bootWarnings().some((w) => w.startsWith('MO_PROVIDER=mtonnet'))).toBe(true);
  });

  it('대소문자를 바꿔 읽는 값만 대소문자를 무시한다(STORAGE_DRIVER=S3 는 정상)', () => {
    process.env.STORAGE_DRIVER = 'S3';
    expect(providerValueProblems()).toEqual([]);
    expect(PROVIDER_VALUES.PAYOUT_PROVIDER).toContain('manual');
  });
});

// ---------------------------------------------------------------------------
describe('F-4 카카오·네이버 로그인 실연동', () => {
  const K = env.social.kakao as { clientId: string; clientSecret: string; redirectUri: string };
  const N = env.social.naver as { clientId: string; clientSecret: string; redirectUri: string };
  const prevK = { ...K };
  const prevN = { ...N };
  afterEach(() => {
    Object.assign(K, prevK);
    Object.assign(N, prevN);
  });

  it('키가 없으면 준비 중 예외, 있으면 실어댑터', () => {
    Object.assign(K, { clientId: '', clientSecret: '', redirectUri: '' });
    expect(() => getSocialAdapter('kakao')).toThrow(SocialNotConfiguredError);
    Object.assign(K, { clientId: 'kid', clientSecret: '', redirectUri: 'https://g.kr/api/auth/social/kakao/callback' });
    expect(getSocialAdapter('kakao')).toBe(kakaoAuthAdapter);
    const u = new URL(kakaoAuthAdapter.getAuthorizeUrl('st8'));
    expect(u.origin + u.pathname).toBe('https://kauth.kakao.com/oauth/authorize');
    expect(u.searchParams.get('client_id')).toBe('kid');
    expect(u.searchParams.get('state')).toBe('st8');
    expect(u.searchParams.get('response_type')).toBe('code');
  });

  it('카카오: 토큰 교환(폼) → 사용자 정보(Bearer) 해석, 인증되지 않은 이메일은 쓰지 않는다', async () => {
    Object.assign(K, { clientId: 'kid', clientSecret: 'ksec', redirectUri: 'https://g.kr/cb' });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/oauth/token')) return new Response(JSON.stringify({ access_token: 'AT', expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ id: 12345, kakao_account: { email: 'a@b.kr', is_email_verified: false, profile: { nickname: '홍길동' } } }), { status: 200 });
    });
    const t = await kakaoAuthAdapter.exchangeCode('CODE', 'st');
    expect(t.accessToken).toBe('AT');
    const body = new URLSearchParams(String(calls[0].init.body));
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('CODE');
    expect(body.get('client_secret')).toBe('ksec');
    const p = await kakaoAuthAdapter.getProfile(t);
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe('Bearer AT');
    expect(p).toEqual({ provider: 'kakao', providerUserId: '12345', email: undefined, name: '홍길동' });
  });

  it('네이버: 200 응답의 error 도 실패로 본다, 정상 프로필 해석', async () => {
    Object.assign(N, { clientId: 'nid', clientSecret: 'nsec', redirectUri: 'https://g.kr/cb' });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'invalid_request', error_description: 'bad code' }), { status: 200 }));
    await expect(naverAuthAdapter.exchangeCode('C', 'S')).rejects.toThrow('bad code');
    vi.stubGlobal('fetch', async (url: string) =>
      url.includes('/token')
        ? new Response(JSON.stringify({ access_token: 'NT', token_type: 'bearer', expires_in: '3600' }), { status: 200 })
        : new Response(JSON.stringify({ resultcode: '00', message: 'success', response: { id: 'nv-1', email: 'n@v.kr', name: '김네이버' } }), { status: 200 }),
    );
    const t = await naverAuthAdapter.exchangeCode('C', 'S');
    expect(await naverAuthAdapter.getProfile(t)).toEqual({ provider: 'naver', providerUserId: 'nv-1', email: 'n@v.kr', name: '김네이버' });
  });

  it('통합 계정 로그인 시작은 키가 있어도 공급자로 보내지 않는다(콜백의 통합 계정 분기 미구현)', async () => {
    Object.assign(K, { clientId: 'kid', clientSecret: '', redirectUri: 'https://g.kr/cb' });
    const res = await unifiedSocialStart(new Request(`${env.baseUrl}/api/auth/social/kakao`), { params: Promise.resolve({ provider: 'kakao' }) });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('/login?error=social_not_ready');
  });
});

// ---------------------------------------------------------------------------
describe('F-5 본인인증 공급자 복귀', () => {
  it('복귀 주소에 요청 토큰이 실리고, mock 공급자는 서버 복귀로 인증을 끝낼 수 없다', async () => {
    expect(identityReturnUrl('abc_DEF-123')).toBe(`${env.baseUrl}/api/identity/return?req=abc_DEF-123`);
    const s = await startIdentityVerification({ purpose: 'RECEIPT', returnPath: '/my/receipts' });
    const req = new URL(s.redirectUrl, env.baseUrl).searchParams.get('req')!;
    const res = await identityReturnGet(new Request(`${env.baseUrl}/api/identity/return?req=${req}&name=x&birthDate=19800101&phone=01012345678`));
    expect(new URL(res.headers.get('location')!).search).toBe('?status=mock');
    const row = await prisma.identityVerification.findFirstOrThrow();
    expect(row.status).toBe('PENDING');
  });
});

// ---------------------------------------------------------------------------
describe('F-6 카드 결제창 복귀', () => {
  beforeEach(async () => {
    process.env.CARD_PAYMENT_ENABLED = 'true';
    await seedRegisteredPayer(fx.payerPhone);
    await prisma.merchantProfile.update({ where: { id: fx.merchantId }, data: { allowCustomAmount: true } });
    await prisma.cardFeePolicy.create({ data: { id: newId(), scope: 'GLOBAL', pgFeeRate: '0.033', platformFeeRate: '0.15', vatIncluded: true, effectiveFrom: new Date(Date.now() - 1000) } });
  });
  async function cardCharge(amount: bigint) {
    const mo = await handleMoInbound(mockMoAdapter.parse(moPayload({ to: fx.moNumber, messageId: `F6-${newId()}` })));
    const r = await confirmChargeAmount({ token: lastSelectAmountToken()!, customAmount: amount, method: 'CARD' });
    expect(r.ok).toBe(true);
    return mo.chargeId!;
  }

  it('서명이 틀리면 거절, 모의 결제창 세션은 서버 복귀로 끝내지 않는다', async () => {
    const chargeId = await cardCharge(10000n);
    expect((await completeCardReturn({ c: chargeId, s: 'x'.repeat(32), authToken: 'A' })).code).toBe('BAD_SIGNATURE');
    expect((await completeCardReturn({ c: chargeId, s: cardReturnSignature(chargeId), authToken: 'A' })).code).toBe('MOCK_RETURN');
    expect(cardReturnUrl(chargeId)).toContain(`/api/payments/card/return?c=${chargeId}&s=`);
  });

  it('실결제창 세션: 승인 재료로 한 번만 승인, 재통지는 중복, 승인 재료 없는 복귀는 출금 없는 실패', async () => {
    const chargeId = await cardCharge(10000n);
    await prisma.cardCheckoutSession.update({ where: { chargeId }, data: { mock: false } });
    const res = await cardReturnGet(new Request(`${env.baseUrl}/api/payments/card/return?c=${chargeId}&s=${cardReturnSignature(chargeId)}&authToken=AUTH-1`));
    expect(new URL(res.headers.get('location')!).search).toBe('?code=OK');
    const again = await completeCardReturn({ c: chargeId, s: cardReturnSignature(chargeId), authToken: 'AUTH-1' });
    expect(again.code).toBe('DUPLICATE');
    expect(await prisma.paymentTransaction.count({ where: { chargeId } })).toBe(1);

    const other = await cardCharge(20000n);
    await prisma.cardCheckoutSession.update({ where: { chargeId: other }, data: { mock: false } });
    const noAuth = await completeCardReturn({ c: other, s: cardReturnSignature(other) });
    expect(noAuth.code).toBe('CANCELED');
    expect(await prisma.paymentTransaction.count({ where: { chargeId: other } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('F-7·F-8 설정 빈 값 · KST 연도', () => {
  it('OUTBOUND_COALESCE_MINUTES="" 는 0분이 아니라 기본 10분', () => {
    process.env.OUTBOUND_COALESCE_MINUTES = '';
    expect(coalesceWaitMs()).toBe(10 * 60_000);
    process.env.OUTBOUND_COALESCE_MINUTES = '3';
    expect(coalesceWaitMs()).toBe(3 * 60_000);
  });

  it('.env.example: 코드가 읽는 연동 변수가 모두 있고, 중복·없는 경로가 없다', () => {
    const ex = read('.env.example');
    for (const k of ['IDENTITY_PROVIDER', 'CARD_PAYMENT_ENABLED', 'BANK_FEED_PROVIDER', 'TIMESTAMP_PROVIDER', 'OCR_PROVIDER', 'TRUSTED_PROXY_HOPS', 'MO_QUICK_REPEAT_ENABLED', 'RELATIONSHIP_OPTOUT_080', 'PAYMENT_SELECT_TTL_SEC']) {
      expect(ex).toMatch(new RegExp(`^${k}=`, 'm'));
    }
    expect(ex.match(/^S3_BUCKET=/gm)).toHaveLength(1);
    expect(ex).not.toContain('/api/payments/hecto/notify');
    expect(read('src/server/db.ts')).not.toContain('Number(process.env.DB_POOL_MAX');
  });

  it('kstYear: UTC 12/31 15:30 은 KST 1/1', () => {
    expect(kstYear(new Date('2026-12-31T15:30:00Z'))).toBe(2027);
    expect(kstYear(new Date('2026-12-31T14:59:00Z'))).toBe(2026);
    for (const f of ['src/app/studio/receipts/page.tsx', 'src/app/my/receipts/page.tsx', 'src/app/actions/fundraising.ts', 'src/app/admin/fundraising/page.tsx', 'src/app/api/studio/receipts/export/route.ts']) {
      expect(read(f)).not.toContain('new Date().getFullYear()');
    }
  });
});

// ---------------------------------------------------------------------------
describe('F-9 외부 연동 준비 현황', () => {
  it('기본 설정: 결제·MO·MT 모의, 지급 모의, 카드 꺼짐, 복귀 주소 노출, 비밀값 없음', () => {
    const rows = integrationReadiness();
    const by = (n: string) => rows.find((r) => r.name === n)!;
    expect(by('계좌 후원(내통장결제)').state).toBe('mock');
    expect(by('계좌 후원(내통장결제)').callbacks).toContain(`${env.baseUrl}/api/payments/hecto/return`);
    expect(by('카드 일시후원').state).toBe('off');
    expect(by('카드 일시후원').callbacks).toEqual([`${env.baseUrl}/api/payments/card/return`]);
    expect(by('본인인증').callbacks).toEqual([`${env.baseUrl}/api/identity/return`]);
    expect(by('정산금 지급(지급대행)').state).toBe('mock');
    expect(by('네이버 블로그').state).toBe('manual');
    const text = JSON.stringify(rows);
    expect(text).not.toContain(env.crypto.sessionSecret);
    expect(text).not.toContain(env.mo.webhookSecret || '\u0000');
  });

  it('지급 manual 은 수동 처리로, 카드를 켜면 모의로 보인다', () => {
    (env.payout as { provider: string }).provider = 'manual';
    process.env.CARD_PAYMENT_ENABLED = 'true';
    const rows = integrationReadiness();
    expect(rows.find((r) => r.name === '정산금 지급(지급대행)')!.state).toBe('manual');
    expect(rows.find((r) => r.name === '카드 일시후원')!.state).toBe('mock');
  });
});

// ---------------------------------------------------------------------------
describe('F-10 AWS KMS 암호화 제공자', () => {
  it('감싼 데이터키 설정 해석: 비었거나 활성 ID 가 없으면 문제', async () => {
    const { parseKmsKeyConfig } = await import('@/server/crypto-provider');
    expect(parseKmsKeyConfig('', '').ok).toBe(false);
    expect(parseKmsKeyConfig('k1=AAAA', 'k2').ok).toBe(false);
    expect(parseKmsKeyConfig('k1=AAAA,k1=BBBB', 'k1').ok).toBe(false);
    const ok = parseKmsKeyConfig('k1=AAAA, k2=BBBB', 'k2');
    expect(ok.ok && ok.config.activeId).toBe('k2');
  });

  it('풀린 키로 암·복호화, 키 교체 뒤에도 옛 암호문을 읽고, 로컬 암호문은 전환기에만 읽는다', async () => {
    const nodeCrypto = await import('node:crypto');
    const { createKmsProvider, kmsProviderFromKeys } = await import('@/server/crypto-provider');
    const { localCryptoProvider } = await import('@/lib/crypto');
    const k1 = nodeCrypto.randomBytes(32);
    const k2 = nodeCrypto.randomBytes(32);
    const p1 = kmsProviderFromKeys(new Map([['k1', k1]]), 'k1', null);
    const c1 = p1.encrypt('010-1234-5678');
    expect(c1.startsWith('v1:kms:k1:')).toBe(true);
    const p2 = kmsProviderFromKeys(new Map([['k1', k1], ['k2', k2]]), 'k2', localCryptoProvider);
    expect(p2.decrypt(c1)).toBe('010-1234-5678');
    expect(p2.encrypt('x').startsWith('v1:kms:k2:')).toBe(true);
    expect(p2.decrypt(localCryptoProvider.encrypt('로컬'))).toBe('로컬');
    expect(() => p1.decrypt(localCryptoProvider.encrypt('로컬'))).toThrow('CRYPTO_MASTER_KEY');

    const saved = { a: process.env.CRYPTO_KMS_DATA_KEYS, b: process.env.CRYPTO_KMS_ACTIVE_KEY_ID };
    process.env.CRYPTO_KMS_DATA_KEYS = `k1=${Buffer.from('wrapped-1').toString('base64')}`;
    process.env.CRYPTO_KMS_ACTIVE_KEY_ID = 'k1';
    const seen: string[] = [];
    const prov = await createKmsProvider(async ({ keyId, wrapped }) => {
      seen.push(`${keyId}:${wrapped.toString()}`);
      return k1;
    });
    expect(seen).toEqual(['k1:wrapped-1']);
    expect(prov.decrypt(c1)).toBe('010-1234-5678');
    await expect(createKmsProvider(async () => Buffer.alloc(16))).rejects.toThrow('32바이트');
    process.env.CRYPTO_KMS_DATA_KEYS = saved.a;
    process.env.CRYPTO_KMS_ACTIVE_KEY_ID = saved.b;
    if (saved.a === undefined) delete process.env.CRYPTO_KMS_DATA_KEYS;
    if (saved.b === undefined) delete process.env.CRYPTO_KMS_ACTIVE_KEY_ID;
  });
});
