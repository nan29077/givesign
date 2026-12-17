import { NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { completeCardReturn } from '@/server/services/card-payment';
import { internalRedirectUrl, readProviderReturnParams } from '@/server/provider-return';
import { clientIpFromRequest, consumeRateLimit } from '@/server/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 카드 일시후원 결제창 복귀 지점 (2026-12-17 점검 F-6).
 *
 * 결제창이 끝나면 브라우저가 이 주소로 돌아온다(GET 쿼리 또는 POST 폼). 결제 건(c)·서명(s)은 우리가 결제창을 열 때
 * 붙인 값이고, 공급자 값은 카드 어댑터(parseReturn)가 읽는다. 승인은 completeCardCheckout 한 곳에서 한 번만 한다.
 * 결과는 결제 결과 화면(/pay/card/result)으로 보낸다 — 금액·카드 정보는 주소에 싣지 않는다.
 */
async function handle(req: Request) {
  const ip = clientIpFromRequest(req) ?? undefined;
  const rate = await consumeRateLimit('card-return', ip, 60, 60);
  if (!rate.ok) return NextResponse.json({ ok: false, message: '요청이 너무 많습니다.' }, { status: 429 });

  const params = await readProviderReturnParams(req);
  if (!params) return NextResponse.redirect(internalRedirectUrl('/pay/card/result?code=BAD_REQUEST'), 303);
  try {
    const r = await completeCardReturn(params);
    return NextResponse.redirect(internalRedirectUrl(`/pay/card/result?code=${encodeURIComponent(r.code)}`), 303);
  } catch (e) {
    logger.error('카드 결제창 복귀 처리 실패', { ip, message: (e as Error).message });
    return NextResponse.redirect(internalRedirectUrl('/pay/card/result?code=ERROR'), 303);
  }
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
