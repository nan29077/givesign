/**
 * 2026-12-17 전체 점검 조치 — 외부 API 연동 기반 화면·복귀 경로 확인.
 *
 *  1) 관리자 시스템 상태 화면에 "외부 연동 준비 현황"(연동별 상태·남은 일·공급자에 등록할 주소)이 보이고 비밀값이 없다.
 *  2) 결제창·인증창 복귀 지점: 헥토 계좌 등록(POST 폼 → 등록 결과 화면), 카드(서명 없는 복귀 거절), 본인인증(mock 은 서버 복귀로 끝내지 않음).
 *  3) 결과 안내 화면(/pay/card/result, /identity/return)이 코드별 문구로 열리고 주소에 결제 정보를 싣지 않는다.
 *  4) 통합 계정 소셜 로그인은 공급자로 보내지 않는다.
 *
 * 전제: 서버(3060) + 시드 DB. 고정 날짜를 쓰지 않는다.
 */
import { launch, createReporter, loginAdmin, bodyText, gotoReady, assertServerUp, BASE, desktop, mobile } from './_helpers.mjs';

await assertServerUp();
const R = createReporter('2026-12-17 전체 점검 조치 — 외부 연동 기반');
const browser = await launch();

const noFollow = (url, init = {}) => fetch(url, { redirect: 'manual', ...init });

try {
  // ───────────────────────── 1. 관리자 외부 연동 준비 현황
  const actx = await browser.newContext(desktop);
  const admin = await actx.newPage();
  await loginAdmin(admin);
  await R.step('시스템 상태: 외부 연동 준비 현황 표', async () => {
    await gotoReady(admin, `${BASE}/admin/system`);
    const t = await bodyText(admin);
    R.ok('제목·주요 연동', ['외부 연동 준비 현황', '계좌 후원(내통장결제)', '카드 일시후원', '정산금 지급(지급대행)', 'MO 수신(후원 문자)', '본인인증', '카카오 로그인(기관 후원 회원)', '개인정보 암호화'].every((s) => t.includes(s)));
    R.ok('공급자에 등록할 주소', t.includes('/api/payments/hecto/return') && t.includes('/api/payments/card/return') && t.includes('/api/identity/return') && t.includes('/api/studio/social/youtube/callback'));
    R.ok('상태 이름(코드값 아님)', t.includes('모의') && !/\bunimplemented\b|\bmissing\b/.test(t));
    return !/dev-only-session-secret|dev-only-phone-hmac-secret|dev-only-mo-webhook-secret/.test(t);
  });
  await actx.close();

  // ───────────────────────── 2. 복귀 지점
  await R.step('헥토 계좌 등록 복귀(POST 폼) → 등록 결과 화면으로 303', async () => {
    const tok = 'e2eToken_abcdefghijklmnop';
    const res = await noFollow(`${BASE}/api/payments/hecto/return?t=${tok}&rid=01JE2EREGISTRATION00`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'authNo=E2EAUTH&outRsltCd=0000',
    });
    const loc = res.headers.get('location') ?? '';
    R.ok('인증번호 전달', loc.includes(`/r/${tok}/complete`) && loc.includes('authNo=E2EAUTH'), loc);
    const fail = await noFollow(`${BASE}/api/payments/hecto/return?t=${tok}&rid=01JE2EREGISTRATION00&outRsltCd=E9`);
    return res.status === 303 && (fail.headers.get('location') ?? '').includes('fail=1');
  });
  await R.step('헥토 복귀: 링크 토큰이 없으면 첫 화면으로', async () => {
    const res = await noFollow(`${BASE}/api/payments/hecto/return?authNo=1`);
    return res.status === 303 && new URL(res.headers.get('location')).pathname === '/';
  });
  await R.step('위조된 등록 결과(남의 등록번호)는 처리하지 않는다', async () => {
    const p = await (await browser.newContext(mobile)).newPage();
    await gotoReady(p, `${BASE}/r/e2eToken_abcdefghijklmnop/complete?registrationId=01JE2EREGISTRATION00&authNo=E2EAUTH`);
    const t = await bodyText(p);
    await p.context().close();
    return t.includes('등록 정보를 찾을 수 없습니다');
  });
  await R.step('카드 결제창 복귀: 서명이 없으면 결제 정보를 확인할 수 없음', async () => {
    const res = await noFollow(`${BASE}/api/payments/card/return?c=01JNOTACHARGE000000&s=bad&authToken=x`, { method: 'POST' });
    return res.status === 303 && (res.headers.get('location') ?? '').endsWith('/pay/card/result?code=BAD_SIGNATURE');
  });
  await R.step('본인인증 복귀: 모의 공급자는 서버 복귀로 끝내지 않는다', async () => {
    const res = await noFollow(`${BASE}/api/identity/return?req=abcdefghijklmnopqrstuvwx&name=x`);
    return res.status === 303 && (res.headers.get('location') ?? '').endsWith('/identity/return?status=mock');
  });

  // ───────────────────────── 3. 결과 안내 화면
  const mctx = await browser.newContext(mobile);
  const page = await mctx.newPage();
  await R.step('카드 결과 화면: 코드별 문구, 모르는 코드는 확인 중', async () => {
    await gotoReady(page, `${BASE}/pay/card/result?code=OK`);
    const ok = await bodyText(page);
    await gotoReady(page, `${BASE}/pay/card/result?code=CANCELED`);
    const cancel = await bodyText(page);
    await gotoReady(page, `${BASE}/pay/card/result?code=%3Cscript%3E`);
    const unknown = await bodyText(page);
    return ok.includes('후원이 완료되었습니다') && cancel.includes('결제는 진행되지 않았습니다') && unknown.includes('확인하고 있습니다');
  });
  await R.step('본인인증 결과 화면: 실패 안내 + 안전한 돌아가기 링크만', async () => {
    await gotoReady(page, `${BASE}/identity/return?status=fail&back=/my/receipts`);
    const t = await bodyText(page);
    const href = await page.getByRole('link', { name: '처음 화면으로 돌아가기' }).getAttribute('href');
    await gotoReady(page, `${BASE}/identity/return?status=fail&back=//evil.example`);
    const evil = await page.getByRole('link', { name: '처음 화면으로 돌아가기' }).count();
    return t.includes('본인인증이 완료되지 않았습니다') && href === '/my/receipts' && evil === 0;
  });
  await R.step('모바일 결과 화면 가로 넘침 없음', async () => {
    for (const u of ['/pay/card/result?code=PAYMENT_FAILED', '/identity/return?status=error']) {
      await gotoReady(page, BASE + u);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 1) return false;
    }
    return true;
  });
  await mctx.close();

  // ───────────────────────── 4. 통합 계정 소셜 로그인
  await R.step('통합 계정 소셜 로그인 시작은 준비 중으로 돌려보낸다', async () => {
    const res = await noFollow(`${BASE}/api/auth/social/kakao`);
    return res.status === 303 && (res.headers.get('location') ?? '').includes('/login?error=social_not_ready');
  });
} catch (e) {
  R.ok('스크립트 실행', false, String(e?.message ?? e).slice(0, 200));
} finally {
  await browser.close();
}
R.finish();
