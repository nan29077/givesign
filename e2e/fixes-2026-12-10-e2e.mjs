/**
 * 2026-12-10 전체 점검 조치 — 화면 흐름 확인.
 *
 *  1) 봉사만 신청한 회원(결제 연결 행 없음): 기관 명단의 링크로 후원자 상세가 열리고, 회원은 월간 안내 수신을 끌 수 있다.
 *  2) 보관 뒤 목록으로 이동한다(폼이 사라지는 화면에서도 이동).
 *  3) 관리자·기관 화면에 코드값(RECURRING_DEBIT · WELFARE_FACILITY · CONFIRM_LINK 등)이 그대로 보이지 않는다.
 *  4) 후원자 화면 용어(누적 후원 · 후원 한도 · 표시 이름).
 *
 * 전제: 서버(3060) + 시드 DB. 고정 날짜를 쓰지 않는다.
 */
import { launch, createReporter, login, loginAdmin, bodyText, gotoReady, assertServerUp, BASE, ACCOUNTS, SEED, desktop, mobile } from './_helpers.mjs';

await assertServerUp();
const R = createReporter('2026-12-10 전체 점검 조치');
const browser = await launch();
const stamp = Date.now().toString().slice(-8);
const ORG = SEED.merchant2Code;
const ORG_URL = `${BASE}/donate/${ORG}`;
const MEMBER_NAME = `봉사${stamp.slice(-4)}`;
const PHONE = `0107${stamp.slice(-7)}`;
const settle = async (p, ms = 900) => { await p.waitForLoadState('networkidle').catch(() => {}); await p.waitForTimeout(ms); };
const checkAll = async (p, names) => { for (const n of names) await p.locator(`input[name="${n}"]`).first().evaluate((e) => { if (!e.checked) e.click(); }); };

try {
  // ───────────────────────── 1. 봉사만 신청한 회원
  const mctx = await browser.newContext(mobile);
  const page = await mctx.newPage();
  page.on('dialog', (d) => d.accept());
  await R.step('회원 가입 → 휴대폰 인증', async () => {
    await gotoReady(page, `${ORG_URL}/signup`);
    await page.fill('input[name=email]', `vol${stamp}@example.com`);
    await page.fill('input[name=name]', MEMBER_NAME);
    await page.fill('input[name=password]', 'member-pass-1');
    await page.fill('input[name=passwordConfirm]', 'member-pass-1');
    await checkAll(page, ['agreeTerms', 'agreeAge']);
    await Promise.all([page.waitForURL(/\/my$/, { timeout: 20000 }), page.click('button[type=submit]')]);
    await page.fill('input[name=phone]', PHONE);
    await page.getByRole('button', { name: '인증번호 받기' }).click();
    await page.locator('input[name=otp]').waitFor({ timeout: 15000 });
    await page.fill('input[name=otp]', (await bodyText(page)).match(/인증번호\s*(\d{6})/)?.[1] ?? '000000');
    await page.getByRole('button', { name: '확인', exact: true }).click();
    await settle(page, 1500);
  });
  await R.step('회원 화면에서 자원봉사 신청 → 봉사 화면으로 이동', async () => {
    await gotoReady(page, `${ORG_URL}/my/volunteer/apply`);
    await page.locator('input[name=interests]').first().evaluate((e) => e.click());
    await page.locator('input[name=days]').first().evaluate((e) => e.click());
    await checkAll(page, ['safetyPledge', 'agree']);
    await Promise.all([page.waitForURL(/\/my\/volunteer$/, { timeout: 20000 }), page.getByRole('button', { name: '신청서 제출' }).click()]);
    return (await bodyText(page)).includes('접수');
  });
  await R.step('회원 알림 설정: 봉사만 신청한 기관도 월간 안내를 끌 수 있다', async () => {
    await gotoReady(page, `${ORG_URL}/my/settings`);
    const before = await bodyText(page);
    if (!before.includes('월간 후원 안내')) return false;
    await page.getByRole('button', { name: '그만 받기' }).first().click();
    await settle(page, 1500);
    await gotoReady(page, `${ORG_URL}/my/settings`);
    const after = await bodyText(page);
    R.ok('수신 거부가 저장됐다', after.includes('받지 않음') && after.includes('다시 받기'), after.match(/월간 후원 안내[\s\S]{0,120}/)?.[0]?.replace(/\n/g, ' '));
    return !after.includes('후원한 기관이 아닙니다');
  });
  await mctx.close();

  // ───────────────────────── 2. 기관 콘솔
  const sctx = await browser.newContext(desktop);
  const studio = await sctx.newPage();
  studio.on('dialog', (d) => d.accept());
  await login(studio, ACCOUNTS.merchant2, { expectUrl: /\/studio/ });
  await R.step('기관 명단 → 봉사만 신청한 사람의 후원자 상세가 열린다', async () => {
    await gotoReady(studio, `${BASE}/studio/supporters`);
    // 명단의 이름은 후원자 표시 이름이라 회원 이름과 다를 수 있다 — 가린 번호의 끝 4자리로 찾는다.
    const href = await studio.evaluate((tail) => {
      const row = [...document.querySelectorAll('tr')].find((tr) => tr.innerText.includes(`-${tail}`));
      return row?.querySelector('a[href^="/studio/donors/"]')?.getAttribute('href') ?? null;
    }, PHONE.slice(-4));
    if (!href) { R.ok('명단에 상세 링크가 있다', false, '링크 없음'); return false; }
    const res = await studio.goto(BASE + href, { waitUntil: 'networkidle' });
    const t = await bodyText(studio);
    R.ok('후원자 상세가 200 으로 열린다', res?.status() === 200, `status=${res?.status()}`);
    R.ok('상세에 수신 거부가 반영돼 있다', t.includes('이 기관 안내 수신 거부'), t.match(/안내 수신[\s\S]{0,40}/)?.[0]?.replace(/\n/g, ' '));
    return t.includes('이 기관과 이어진 날');
  });
  await R.step('다른 기관 후원자 주소로는 열리지 않는다', async () => {
    const res = await studio.goto(`${BASE}/studio/donors/01ZZZZZZZZZZZZZZZZZZZZZZZZ`, { waitUntil: 'domcontentloaded' });
    return res?.status() === 404;
  });
  await R.step('후원 항목 보관 → 목록으로 이동 → 되살리기', async () => {
    await gotoReady(studio, `${BASE}/studio/products`);
    const target = await studio.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).find((h) => /^\/studio\/products\/[0-9A-Z]{20,}$/.test(h)));
    if (!target) return false;
    await gotoReady(studio, BASE + target);
    await studio.getByRole('button', { name: '보관', exact: true }).first().click();
    await studio.waitForTimeout(500);
    const confirm = studio.getByRole('button', { name: /^(확인|보관)$/ }).last();
    if (await confirm.count()) await confirm.click().catch(() => {});
    await studio.waitForURL(/\/studio\/products(\?.*)?$/, { timeout: 15000 });
    R.ok('보관 뒤 목록 화면이다', /\/studio\/products(\?.*)?$/.test(studio.url()), studio.url());
    // 원래대로 되살린다(다른 스크립트에 영향 없게).
    await gotoReady(studio, `${BASE}/studio/products?view=archived`);
    const restore = studio.getByRole('button', { name: '되살리기' }).first();
    if (await restore.count()) { await restore.click(); await settle(studio, 1200); }
    return true;
  });
  await R.step('기관 설정·채널 화면에 내부 코드가 보이지 않는다', async () => {
    await gotoReady(studio, `${BASE}/studio/settings?tab=channel`);
    const set = await bodyText(studio);
    R.ok('결제 모드 설명에 코드값 없음', !/CONFIRM_LINK|DIRECT_TRIGGER/.test(set) && set.includes('확인형') && set.includes('즉시형'));
    await gotoReady(studio, `${BASE}/studio/content`);
    const content = await bodyText(studio);
    return !content.includes('LLM_PROVIDER');
  });
  await sctx.close();

  // ───────────────────────── 3. 관리자
  const actx = await browser.newContext(desktop);
  const admin = await actx.newPage();
  await loginAdmin(admin);
  await R.step('관리자 모금 현황: 기관 유형이 이름으로 보인다', async () => {
    await gotoReady(admin, `${BASE}/admin/fundraising?tab=orgs`);
    const t = await bodyText(admin);
    return !/WELFARE_(CORPORATION|FACILITY)/.test(t) && /사회복지(법인|시설)/.test(t);
  });
  await R.step('관리자 계정 목록: 권한이 이름으로 보인다', async () => {
    await gotoReady(admin, `${BASE}/admin/users`);
    const t = await bodyText(admin);
    return !t.includes('SUPER_ADMIN') && t.includes('최고 관리자');
  });
  await R.step('관리자 후원자 상세: 동의 종류가 이름으로 보인다', async () => {
    await gotoReady(admin, `${BASE}/admin/payers`);
    const hrefs = await admin.evaluate(() => [...document.querySelectorAll('a[href^="/admin/payers/"]')].map((a) => a.getAttribute('href')));
    for (const h of [...new Set(hrefs)].slice(0, 6)) {
      await gotoReady(admin, BASE + h);
      const t = await bodyText(admin);
      if (/TERMS_SERVICE|WITHDRAWAL_AGREE|RECURRING_DEBIT|VOLUNTEER_PRIVACY|RECEIPT_ISSUANCE|AGE_CONFIRM/.test(t)) return false;
    }
    return true;
  });
  await actx.close();

  // ───────────────────────── 4. 후원자 화면 용어
  const pctx = await browser.newContext(mobile);
  const payer = await pctx.newPage();
  await login(payer, ACCOUNTS.payer, { expectUrl: /\/my/ });
  await R.step('마이페이지 용어: 누적 후원 · 후원 한도 · 표시 이름', async () => {
    await gotoReady(payer, `${BASE}/my`);
    const home = await bodyText(payer);
    R.ok('홈: 누적 후원', home.includes('누적 후원') && !home.includes('누적 결제'));
    await gotoReady(payer, `${BASE}/my/account`);
    const acc = await bodyText(payer);
    R.ok('내 정보: 후원 한도·후원 차단·표시 이름', acc.includes('후원 한도') && acc.includes('후원 차단') && !acc.includes('닉네임'), acc.match(/.{0,20}닉네임.{0,20}/)?.[0] ?? '');
    await gotoReady(payer, `${BASE}/my/agreements`);
    const ag = await bodyText(payer);
    return ag.includes('월간 후원 안내 받기');
  });
  await pctx.close();
} catch (e) {
  R.ok('스크립트 실행', false, String(e?.message ?? e).slice(0, 200));
} finally {
  await browser.close();
}
R.finish();
