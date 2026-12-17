import { NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { parseHectoRegistrationReturn } from '@/server/adapters/payment/hecto';
import { internalRedirectUrl, readProviderReturnParams } from '@/server/provider-return';
import { clientIpFromRequest, consumeRateLimit } from '@/server/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 헥토 내통장결제 계좌 등록 결제창의 복귀 지점 (2026-12-17 점검 F-1).
 *
 * 결제창은 결과를 이 주소로 돌려준다(GET 쿼리 또는 POST 폼). 이 처리기는 아무것도 확정하지 않는다 —
 * 링크 토큰(t)·등록번호(rid)는 우리가 결제창을 열 때 붙인 값이고, 결제사 값은 인증번호·결과 코드만 읽어
 * 계좌 등록 결과 화면(`/r/{t}/complete`)으로 넘긴다. 빌키 발급·소유자 대조·1회용 링크 소비는 그 화면이
 * 예전과 같은 경로(completeRegistration)로 한다. 결제사 통지 내용만으로 성공 처리하지 않는다.
 */
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ID_RE = /^[0-9A-Za-z_]{10,64}$/;

async function handle(req: Request) {
  const ip = clientIpFromRequest(req) ?? undefined;
  const rate = await consumeRateLimit('hecto-return', ip, 60, 60);
  if (!rate.ok) return NextResponse.json({ ok: false, message: '요청이 너무 많습니다.' }, { status: 429 });

  const params = await readProviderReturnParams(req);
  if (!params) return NextResponse.json({ ok: false, message: '요청 형식이 올바르지 않습니다.' }, { status: 400 });

  const token = params.t ?? '';
  const registrationId = params.rid ?? '';
  if (!TOKEN_RE.test(token) || !ID_RE.test(registrationId)) {
    logger.warn('헥토 계좌 등록 복귀: 토큰·등록번호 없음', { ip });
    return NextResponse.redirect(internalRedirectUrl('/'), 303);
  }

  const parsed = parseHectoRegistrationReturn(params);
  const q = new URLSearchParams({ registrationId });
  if (parsed.failed) {
    q.set('fail', '1');
    if (parsed.code) q.set('code', parsed.code.slice(0, 40));
    q.set('message', (parsed.message ?? '계좌 인증이 완료되지 않았습니다.').slice(0, 200));
  } else {
    q.set('authNo', parsed.authNo!);
  }
  return NextResponse.redirect(internalRedirectUrl(`/r/${token}/complete?${q.toString()}`), 303);
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
