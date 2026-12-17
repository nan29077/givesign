import { NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { getIdentityAdapter } from '@/server/adapters/identity';
import { completeIdentityVerification, safeReturnPath } from '@/server/services/identity';
import { internalRedirectUrl, readProviderReturnParams } from '@/server/provider-return';
import { clientIpFromRequest, consumeRateLimit } from '@/server/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 본인인증 공급자 복귀 지점 (2026-12-17 점검 F-5).
 *
 * 공급자 인증창이 끝나면 브라우저가 이 주소로 돌아온다(GET 쿼리 또는 POST 폼). `req` 는 우리가 인증을 시작할 때
 * 붙인 요청 토큰이고, 나머지 값은 해석하지 않고 그대로 어댑터(fetchResult)에 넘긴다 — 결과 확인은 어댑터가
 * 공급자 규격대로 한다. 이 처리기는 공급자를 바꿔도 고치지 않는다.
 *
 * mock 공급자는 여기로 받지 않는다. 모의 인증은 /mock/identity 화면에서만 끝난다(아무 값이나 보내 인증된 것처럼
 * 만들 수 없게).
 */
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

async function handle(req: Request) {
  const ip = clientIpFromRequest(req) ?? undefined;
  const rate = await consumeRateLimit('identity-return', ip, 30, 60);
  if (!rate.ok) return NextResponse.json({ ok: false, message: '요청이 너무 많습니다.' }, { status: 429 });

  if (getIdentityAdapter().info().mode === 'mock') {
    return NextResponse.redirect(internalRedirectUrl('/identity/return?status=mock'), 303);
  }

  const params = await readProviderReturnParams(req);
  const token = params?.req ?? '';
  if (!params || !TOKEN_RE.test(token)) {
    return NextResponse.redirect(internalRedirectUrl('/identity/return?status=invalid'), 303);
  }
  const { req: _req, ...payload } = params;
  void _req;

  try {
    const r = await completeIdentityVerification({ requestToken: token, payload });
    if (r.ok) return NextResponse.redirect(internalRedirectUrl(safeReturnPath(r.returnPath)), 303);
    const q = new URLSearchParams({ status: 'fail' });
    if (r.returnPath) q.set('back', safeReturnPath(r.returnPath));
    return NextResponse.redirect(internalRedirectUrl(`/identity/return?${q.toString()}`), 303);
  } catch (e) {
    // 어댑터 미구현(규격 수령 전)·공급자 오류. 원문은 로그로만 남긴다.
    logger.warn('본인인증 결과 반영 실패', { ip, message: (e as Error).message });
    return NextResponse.redirect(internalRedirectUrl('/identity/return?status=error'), 303);
  }
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
