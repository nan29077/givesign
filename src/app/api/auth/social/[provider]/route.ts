import { env } from '@/lib/env';
import { NextResponse } from 'next/server';
import {
  SOCIAL_PROVIDERS,
  socialProviderStatus,
  getSocialAdapter,
  SocialNotConfiguredError,
  type SocialProvider,
} from '@/server/adapters/social';
import { generateToken } from '@/lib/crypto';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 통합 계정(관리자·기관·통합 후원자) 소셜 로그인 개방 여부. 콜백의 통합 계정 분기를 구현할 때 함께 켠다. */
const UNIFIED_SOCIAL_LOGIN_ENABLED = false;

/**
 * 소셜 간편 로그인 시작.
 *
 * 아직 OAuth 앱이 등록되지 않았으므로, 키가 없으면 인증을 시도하지 않고
 * 로그인/회원가입 화면으로 되돌려 "연동 준비 중"임을 알린다.
 */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider: raw } = await ctx.params;
  const url = new URL(req.url);
  const mode = url.searchParams.get('mode') === 'signup' ? 'signup' : 'login';
  const backTo = mode === 'signup' ? '/signup' : '/login';

  if (!SOCIAL_PROVIDERS.includes(raw as SocialProvider)) {
    return NextResponse.redirect(new URL(`${backTo}?error=social_unknown`, req.url), 303);
  }
  const provider = raw as SocialProvider;
  const status = socialProviderStatus(provider);

  if (!status.ready) {
    logger.info('소셜 로그인 미연동 요청', { provider, missing: status.missing, mode });
    return NextResponse.redirect(
      new URL(`${backTo}?error=social_not_ready&provider=${provider}`, req.url),
      303,
    );
  }

  // 2026-12-17 점검 F-4: 카카오·네이버 어댑터가 실연동되면서, 여기서 공급자로 보내면 돌아온 콜백(통합 계정 분기)은
  // 아직 로그인을 처리하지 않아 동의만 받고 "준비 중" 이 된다. 통합 계정 소셜 로그인(기존 계정 연결 정책)이 정해질
  // 때까지는 공급자로 보내지 않는다. 기관 후원 회원 로그인(/donate/[code]/social)은 그대로 연다.
  if (!UNIFIED_SOCIAL_LOGIN_ENABLED) {
    logger.info('통합 계정 소셜 로그인 미개방 요청', { provider, mode });
    return NextResponse.redirect(new URL(`${backTo}?error=social_not_ready&provider=${provider}`, req.url), 303);
  }

  try {
    const state = generateToken(16);
    const authorizeUrl = getSocialAdapter(provider).getAuthorizeUrl(state);
    const res = NextResponse.redirect(authorizeUrl, 303);
    // CSRF 방어용 state 는 쿠키에 보관하고 콜백에서 대조한다.
    res.cookies.set(`givesign_social_state_${provider}`, state, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' && env.baseUrl.startsWith('https'),
      path: '/',
      maxAge: 600,
    });
    res.cookies.set('givesign_social_mode', mode, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' && env.baseUrl.startsWith('https'),
      path: '/',
      maxAge: 600,
    });
    return res;
  } catch (e) {
    const message =
      e instanceof SocialNotConfiguredError
        ? 'social_not_ready'
        : // 문구 원문(detail)은 주소에 싣지 않는다. 받는 화면이 코드로만 문구를 고른다.
          'social_error';
    logger.warn('소셜 로그인 시작 실패', { provider, message: (e as Error).message });
    return NextResponse.redirect(new URL(`${backTo}?error=${message}&provider=${provider}`, req.url), 303);
  }
}
