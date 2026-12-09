/**
 * 2026-12-09 점검 조치 화면 흐름 — 기관 후원 회원(비밀번호·정기후원·자원봉사), 문자 후원 화면 용어, 수수료 비표시, 후원방식별 요율.
 *
 * 실제 화면을 클릭·입력해 확인한다(서버 + 시드 DB 필요, 결제·문자 어댑터는 mock).
 *  1. 문자 후원 최초 등록·금액 선택 화면: 수수료가 보이지 않고 후원 용어만 쓴다. 안내 문자도 같다.
 *  2. 기관 후원 회원: 가입 → 휴대폰 인증 → 회원 화면 안에서 정기후원 신청(본인 확인 뒤) · 자원봉사 신청/철회
 *  3. 회원 비밀번호: 변경 → 찾기(이메일 + 인증해 둔 번호) → 관리자 임시 비밀번호
 *  4. 관리자: 후원방식별 수수료율 등록 → 기관 정산 화면 표시, 구성원 명단의 회원 구분
 *
 * 실행: node e2e/member-2026-12-09-e2e.mjs (run-all 에 등록됨)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { launch, createReporter, loginAdmin, login, bodyText, gotoReady, BASE, ACCOUNTS, SEED, desktop, mobile, assertServerUp } from './_helpers.mjs';

await assertServerUp();
const r = createReporter('2026-12-09 기관 후원 회원 · 후원 화면 용어 · 수수료');
const browser = await launch();
const HERE = path.dirname(fileURLToPath(import.meta.url));
const stamp = Date.now().toString().slice(-8);
const ORG = SEED.merchant2Code; // 시드 후원자(010-1234-5678)가 정기후원을 아직 하지 않은 기관
const ORG_URL = `${BASE}/donate/${ORG}`;
const SEED_PHONE = '01012345678';

function envValue(key) {
  if (process.env[key]) return process.env[key];
  try {
    return fs.readFileSync(path.join(HERE, '..', '.env'), 'utf8').match(new RegExp(`^${key}\\s*=\\s*"?([^"\\n]*)"?`, 'm'))?.[1] ?? '';
  } catch {
    return '';
  }
}

/** mock 문자 수신(웹훅). 실제 사업자와 같은 서명 헤더를 붙인다. */
async function sendMo(from, to, text) {
  const body = JSON.stringify({ messageId: `MO-E2E-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, to, from, text, type: 'SMS', receivedAt: new Date().toISOString() });
  const secret = envValue('MO_WEBHOOK_SECRET');
  const sig = secret ? crypto.createHmac('sha256', secret).update(body).digest('hex') : '';
  const res = await fetch(`${BASE}/api/webhooks/mo`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'x-givesign-signature': sig } : {}) }, body });
  return res.json();
}
async function outbox() {
  const res = await fetch(`${BASE}/api/dev/outbox`);
  return (await res.json()).outbox ?? [];
}
const devCodeIn = (text) => text.match(/인증번호\s*(\d{6})/)?.[1] ?? null;
const settle = async (page, ms = 900) => { await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(ms); };
async function checkAll(page, names) {
  for (const n of names) await page.locator(`input[name="${n}"]`).first().evaluate((e) => { if (!e.checked) e.click(); });
}

try {
  // ───────────────────────── 1. 문자 후원 화면: 용어·수수료 비표시
  const anon = await (await browser.newContext(mobile)).newPage();
  const newPhone = `0107${stamp.slice(-7)}`;
  await r.step('신규 번호 문자 → 최초 등록 안내', async () => (await sendMo(newPhone, SEED.merchant1Mo, '따뜻한 겨울 보내세요')).result === 'UNREGISTERED_DONOR');
  const reg = (await outbox()).find((m) => m.to === newPhone && m.template === 'REGISTER_GUIDE');
  const regLink = reg?.text.match(/https?:\/\/\S+\/r\/[A-Za-z0-9_-]+/)?.[0];
  r.ok('등록 안내 문자에 등록 링크가 있다', Boolean(regLink));
  if (regLink) {
    await gotoReady(anon, regLink);
    const t = await bodyText(anon);
    r.ok('계좌 등록 화면에 수수료가 보이지 않는다', !t.includes('수수료'), t.match(/.{0,20}수수료.{0,20}/)?.[0] ?? '');
    r.ok('계좌 등록 화면: 후원 금액 안내', t.includes('후원 금액 안내') && t.includes('고른 후원 금액 그대로'));
    r.ok('표시 이름 영역에 SNS 선택이 없다', !/YouTube|Instagram|TikTok|밤톨이|닉네임/.test(t));
    r.ok('계좌 등록 화면 가로 넘침 없음', !(await anon.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2)));
    await anon.locator('input[type=checkbox]').evaluateAll((els) => els.forEach((e) => { if (!e.checked) e.click(); }));
    await anon.getByRole('button', { name: '동의하고 계좌 등록하기' }).click();
    await anon.waitForURL(/\/mock\/pg\/register/, { timeout: 20_000 });
    await anon.fill('input[placeholder="숫자만 입력"]', '12345678901234');
    await anon.fill('input[placeholder="000000"]', '123456');
    await anon.click('button[type=submit]');
    await settle(anon, 2500);
  }
  await r.step('등록 뒤 문자 → 금액 선택 링크', async () => (await sendMo(newPhone, SEED.merchant1Mo, '응원합니다')).status === 'PENDING_AMOUNT');
  const sel = (await outbox()).find((m) => m.to === newPhone && m.template === 'SELECT_AMOUNT');
  r.ok('금액 선택 안내 문자: 후원 용어', Boolean(sel) && sel.text.includes('후원을 진행합니다') && sel.text.includes('아직 후원되지 않았습니다') && !/상품|결제를 진행/.test(sel.text), sel?.text.slice(0, 120) ?? '문자 없음');
  const selLink = sel?.text.match(/https?:\/\/\S+\/r\/[A-Za-z0-9_-]+/)?.[0];
  if (selLink) {
    await gotoReady(anon, selLink);
    const t = await bodyText(anon);
    r.ok('금액 선택 화면: 후원 항목 선택', t.includes('후원 항목 선택') && t.includes('후원하기'));
    r.ok('금액 선택 화면에 상품·구매·포인트·결제하기·수수료가 없다', !/상품|구매|포인트|결제하기|수수료|후원 지급/.test(t), t.match(/.{0,12}(상품|구매|포인트|결제하기|수수료|후원 지급).{0,12}/)?.[0] ?? '');
    await anon.locator('button[type=submit]').last().click();
    await anon.waitForURL(/\/mock\/pg\/pin/, { timeout: 20_000 }).catch(() => {});
    r.ok('후원하기 → PIN 화면으로 이동', /\/mock\/pg\/pin/.test(anon.url()), anon.url());
    if (/\/mock\/pg\/pin/.test(anon.url())) {
      await anon.fill('input[placeholder="000000"]', '123456');
      await anon.getByRole('button', { name: 'PIN 입력하고 결제하기' }).click();
      await settle(anon, 2500);
      r.ok('PIN 입력 → 후원 완료', (await bodyText(anon)).includes('완료'));
    }
  }
  await anon.context().close();

  // ───────────────────────── 2. 기관 후원 회원: 가입 → 인증 → 정기후원·봉사 신청
  const mctx = await browser.newContext(mobile);
  const page = await mctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message ?? e)));
  const email = `member${stamp}@example.com`;
  const PW1 = 'member-pass-1';
  const PW2 = 'member-pass-2';
  const PW3 = 'member-pass-3';

  await gotoReady(page, `${ORG_URL}/login`);
  r.ok('회원 로그인 화면에 비밀번호 찾기 링크', (await page.locator(`a[href="/donate/${ORG}/reset-password"]`).count()) > 0);
  await gotoReady(page, `${ORG_URL}/signup`);
  await page.fill('input[name=email]', email);
  await page.fill('input[name=name]', '점검회원');
  await page.fill('input[name=password]', PW1);
  await page.fill('input[name=passwordConfirm]', PW1);
  await checkAll(page, ['agreeTerms', 'agreeAge']);
  await Promise.all([page.waitForURL(/\/my$/, { timeout: 20_000 }), page.click('button[type=submit]')]);
  r.ok('회원 가입 → 마이페이지', /\/my$/.test(page.url()));
  r.ok('회원 메뉴에 자원봉사 탭', (await page.locator(`a[href="/donate/${ORG}/my/volunteer"]`).count()) > 0);

  await gotoReady(page, ORG_URL);
  r.ok('로그인 회원: 정기후원 버튼이 회원 화면으로', (await page.locator(`a[href^="/donate/${ORG}/my/recurring/new"]`).count()) > 0);
  r.ok('로그인 회원: 자원봉사 신청 버튼이 회원 화면으로', (await page.locator(`a[href="/donate/${ORG}/my/volunteer/apply"]`).count()) > 0);
  r.ok('로그인 회원: 통합 계정 신청 링크가 없다', (await page.locator('a[href^="/my/recurring/new"], a[href^="/my/volunteer/apply"]').count()) === 0);
  r.ok('로그인 회원 안내 문구', (await bodyText(page)).includes('이 기관 회원 화면에서 바로 진행됩니다'));

  await gotoReady(page, `${ORG_URL}/my/recurring/new`);
  r.ok('휴대폰 인증 전: 정기후원 신청은 인증 안내', (await bodyText(page)).includes('휴대폰 번호를 인증하면'));
  await gotoReady(page, `${ORG_URL}/my/volunteer/apply`);
  r.ok('휴대폰 인증 전: 봉사 신청은 인증 안내', (await bodyText(page)).includes('휴대폰 번호를 인증하면'));

  // 휴대폰 인증(시드 후원자 번호 — 계좌 등록 완료)
  await gotoReady(page, `${ORG_URL}/my`);
  await page.fill('input[name=phone]', SEED_PHONE);
  await page.getByRole('button', { name: '인증번호 받기' }).click();
  await page.locator('input[name=otp]').waitFor({ timeout: 15_000 });
  const otp1 = devCodeIn(await bodyText(page));
  r.ok('휴대폰 인증번호 발송(테스트 환경 표시)', Boolean(otp1));
  await page.fill('input[name=otp]', otp1 ?? '000000');
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await settle(page, 1500);
  await gotoReady(page, `${ORG_URL}/my`);
  r.ok('휴대폰 인증 완료 → 번호 연결', (await bodyText(page)).includes('010-****-5678'));

  // 정기후원 신청: 본인 확인 전에는 거절
  await gotoReady(page, `${ORG_URL}/my/recurring/new`);
  let t = await bodyText(page);
  r.ok('정기후원 신청서가 회원 화면에 열린다', t.includes('정기후원 신청') && t.includes('본인 확인') && t.includes('매월 후원 금액'));
  r.ok('정기후원 신청 화면 가로 넘침 없음', !(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2)));
  await page.fill('input[name=amount]', '20000');
  await checkAll(page, ['agree']);
  await page.getByRole('button', { name: '정기후원 시작' }).click();
  await settle(page, 1500);
  r.ok('본인 확인 전 신청은 거절된다', /본인 확인|인증/.test(await bodyText(page)) && /recurring\/new/.test(page.url()));
  await page.getByRole('button', { name: '인증번호 받기' }).click();
  await page.locator('input[name=otp]').waitFor({ timeout: 15_000 });
  const otp2 = devCodeIn(await bodyText(page));
  await page.fill('input[name=otp]', otp2 ?? '000000');
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await settle(page, 1500);
  r.ok('본인 확인 완료', (await bodyText(page)).includes('본인 확인이 끝났습니다'));
  await page.fill('input[name=amount]', '20000');
  await checkAll(page, ['agree']);
  await Promise.all([page.waitForURL(/\/my\/recurring$/, { timeout: 20_000 }).catch(() => {}), page.getByRole('button', { name: '정기후원 시작' }).click()]);
  await settle(page, 1200);
  t = await bodyText(page);
  r.ok('정기후원 등록 → 회원 정기후원 관리 화면', /\/my\/recurring$/.test(page.url()) && t.includes('20,000원'), `${page.url()} ${t.slice(0, 120)}`);
  await gotoReady(page, `${ORG_URL}/my/recurring/new`);
  r.ok('이미 약정이 있으면 새 신청 대신 관리 안내', (await bodyText(page)).includes('이미 이 기관에 정기후원이 등록되어 있습니다'));

  // 자원봉사 신청 → 내역 → 철회
  await gotoReady(page, `${ORG_URL}/my/volunteer/apply`);
  r.ok('봉사 신청서가 회원 화면에 열린다', (await bodyText(page)).includes('활동 분야'));
  await page.locator('input[name=interests]').first().evaluate((e) => e.click());
  await page.locator('input[name=days]').first().evaluate((e) => e.click());
  await checkAll(page, ['safetyPledge', 'agree']);
  await Promise.all([page.waitForURL(/\/my\/volunteer$/, { timeout: 20_000 }).catch(() => {}), page.getByRole('button', { name: '신청서 제출' }).click()]);
  await settle(page, 1200);
  t = await bodyText(page);
  r.ok('봉사 신청 접수 → 회원 자원봉사 화면', /\/my\/volunteer$/.test(page.url()) && /접수|확인 중|신청/.test(t), `${page.url()}`);
  r.ok('회원 자원봉사 화면에 철회 버튼', (await page.getByRole('button', { name: '신청 철회' }).count()) > 0);
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: '신청 철회' }).first().click();
  await settle(page, 1500);
  r.ok('봉사 신청 철회', (await bodyText(page)).includes('철회'));

  // ───────────────────────── 3. 비밀번호 변경 → 찾기 → 임시 비밀번호
  await gotoReady(page, `${ORG_URL}/my`);
  await page.locator('summary', { hasText: '비밀번호 변경' }).click();
  await page.fill('input[name=currentPassword]', 'wrong-password');
  await page.fill('input[name=password]', PW2);
  await page.fill('input[name=passwordConfirm]', PW2);
  await page.getByRole('button', { name: '비밀번호 바꾸기' }).click();
  await settle(page, 1200);
  r.ok('틀린 현재 비밀번호는 거절', (await bodyText(page)).includes('지금 쓰는 비밀번호가 맞지 않습니다'));
  await page.fill('input[name=currentPassword]', PW1);
  await page.fill('input[name=password]', PW2);
  await page.fill('input[name=passwordConfirm]', PW2);
  await page.getByRole('button', { name: '비밀번호 바꾸기' }).click();
  await settle(page, 1500);
  r.ok('비밀번호 변경 완료', (await bodyText(page)).includes('비밀번호를 바꿨습니다'));

  const memberLogin = async (p, pw) => {
    await gotoReady(p, `${ORG_URL}/login`);
    await p.fill('input[name=email]', email);
    await p.fill('input[name=password]', pw);
    await p.click('button[type=submit]');
    await settle(p, 1500);
    return /\/my$/.test(p.url());
  };
  await mctx.clearCookies();
  r.ok('예전 비밀번호로는 로그인되지 않는다', !(await memberLogin(page, PW1)));
  r.ok('새 비밀번호로 로그인된다', await memberLogin(page, PW2));
  await mctx.clearCookies();

  // 찾기: 이메일 + 인증해 둔 번호
  await gotoReady(page, `${ORG_URL}/reset-password`);
  r.ok('비밀번호 찾기 화면', (await bodyText(page)).includes('후원 회원 비밀번호 찾기'));
  await page.fill('input[name=email]', email);
  await page.fill('input[name=phone]', '01099990000');
  await page.getByRole('button', { name: '인증번호 받기' }).click();
  await settle(page, 1500);
  t = await bodyText(page);
  r.ok('번호가 맞지 않아도 같은 안내(회원 여부를 알려 주지 않음), 인증번호는 가지 않는다', t.includes('가입 정보와 맞으면') && !devCodeIn(t.replace(/인증번호 6자리/g, '')));
  await page.fill('input[name=phone]', SEED_PHONE);
  await page.getByRole('button', { name: /인증번호 (다시 )?받기/ }).click();
  await settle(page, 1500);
  const otp3 = (await bodyText(page)).match(/테스트 인증번호\s*(\d{6})/)?.[1] ?? null;
  r.ok('맞는 번호에는 인증번호가 간다', Boolean(otp3));
  await page.fill('input[name=otp]', otp3 ?? '000000');
  await page.fill('form:has(input[name=otp]) input[name=password]', PW3);
  await page.fill('form:has(input[name=otp]) input[name=passwordConfirm]', PW3);
  await page.getByRole('button', { name: '새 비밀번호로 바꾸기' }).click();
  await settle(page, 1500);
  r.ok('인증번호 확인 → 새 비밀번호 적용', (await bodyText(page)).includes('새 비밀번호로 바꿨습니다'));
  r.ok('찾은 비밀번호로 로그인된다', await memberLogin(page, PW3));
  r.ok('회원 화면 페이지 오류 없음', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));

  // 관리자 임시 비밀번호
  const actx = await browser.newContext(desktop);
  const admin = await actx.newPage();
  await loginAdmin(admin);
  await gotoReady(admin, `${BASE}/admin/donor-members?q=${encodeURIComponent(email)}`);
  const row = admin.locator('tr', { hasText: email });
  r.ok('관리자 회원 화면에 임시 비밀번호 발급', (await row.getByRole('button', { name: /임시 비밀번호/ }).count()) > 0);
  await row.locator('input[name=reason]').fill('전화로 본인 확인');
  admin.once('dialog', (d) => d.accept());
  await row.getByRole('button', { name: /임시 비밀번호/ }).click();
  await admin.getByText('한 번만 표시됩니다').waitFor({ timeout: 15_000 }).catch(() => {});
  const temp = (await row.locator('p.font-mono').first().innerText().catch(() => '')).trim();
  r.ok('임시 비밀번호가 한 번 표시된다', temp.length >= 10, temp ? '표시됨' : '표시 안 됨');
  await mctx.clearCookies();
  r.ok('임시 비밀번호 발급 뒤 이전 비밀번호는 쓸 수 없다', !(await memberLogin(page, PW3)));
  r.ok('임시 비밀번호로 로그인된다', temp ? await memberLogin(page, temp) : false);

  // ───────────────────────── 4. 후원방식별 수수료율 · 구성원 명단
  await gotoReady(admin, `${BASE}/admin/fees`);
  t = await bodyText(admin);
  r.ok('수수료 화면: 후원방식별 현재 요율', t.includes('후원방식별 현재 요율') && t.includes('문자 후원') && t.includes('웹 후원') && t.includes('정기후원') && t.includes('카드 후원'));
  const feeForm = admin.locator('form', { has: admin.locator('select[name=donationMethod]') });
  await feeForm.locator('select[name=donationMethod]').selectOption('MO');
  await feeForm.locator('input[name=pgFeeRate]').fill('1.8');
  await feeForm.locator('input[name=platformFeeRate]').fill('5.5');
  admin.once('dialog', (d) => d.accept());
  await feeForm.getByRole('button', { name: '정책 등록' }).click();
  await admin.getByText('문자 후원 수수료율을 등록했습니다').waitFor({ timeout: 15_000 }).catch(() => {});
  await gotoReady(admin, `${BASE}/admin/fees`);
  t = await bodyText(admin);
  r.ok('문자 후원 요율 등록 → 방식별 정책으로 표시', t.includes('방식별 정책') && t.includes('5.5%'), t.match(/문자 후원.{0,60}/)?.[0] ?? '');
  await actx.close();

  const sctx = await browser.newContext(desktop);
  const studio = await sctx.newPage();
  await login(studio, ACCOUNTS.merchant2, { expectUrl: /\/studio/ });
  // 적용 중인 수수료 정책은 정산 원장 탭에 있다.
  await gotoReady(studio, `${BASE}/studio/settlement?tab=ledger`);
  t = await bodyText(studio);
  r.ok('기관 정산 화면에 문자 후원 요율이 보인다', t.includes('문자 후원 요율') && /플랫폼 5\.50?%/.test(t));
  await gotoReady(studio, `${BASE}/studio/supporters`);
  t = await bodyText(studio);
  r.ok('구성원 명단: 회원 구분·회원 표시', t.includes('회원 가입만 함') && (await studio.locator('select[name=role] option[value=MEMBER]').count()) === 1);
  await gotoReady(studio, `${BASE}/studio/recurring`);
  r.ok('기관 정기후원 화면에 회원이 신청한 약정', (await bodyText(studio)).includes('20,000'));
  await sctx.close();
  await mctx.close();
} catch (e) {
  r.ok('스크립트 실행', false, String(e?.message ?? e).slice(0, 300));
} finally {
  await browser.close();
}
r.finish();
