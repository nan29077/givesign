import { env } from '@/lib/env';
import type { AdapterInfo } from '../types';

/**
 * 소셜 간편 로그인 어댑터 (카카오 / 네이버).
 *
 * 공개 OAuth 2.0 규격으로 실연동이 구현되어 있다(2026-12-17 점검 F-4 — 예전에는 키를 넣어도 "구현되지 않음" 예외였다).
 * 키가 설정되지 않은 상태에서는 인증을 시도하지 않고, 임의로 로그인 성공을 만들지 않는다.
 *
 * 실연동 시 필요한 것
 *  - 카카오: 카카오 디벨로퍼스 앱 생성, REST API 키, Redirect URI 등록, 동의항목 설정
 *  - 네이버: 네이버 개발자센터 앱 등록, Client ID/Secret, Callback URL 등록
 */

export type SocialProvider = 'kakao' | 'naver';

export const SOCIAL_PROVIDERS: SocialProvider[] = ['kakao', 'naver'];

export const SOCIAL_LABEL: Record<SocialProvider, string> = {
  kakao: '카카오',
  naver: '네이버',
};

export interface SocialProfile {
  provider: SocialProvider;
  /** 사업자 측 고유 사용자 식별자 */
  providerUserId: string;
  email?: string;
  name?: string;
}

export interface SocialTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
}

export interface SocialAuthAdapter {
  info(): AdapterInfo;
  /** 동의 화면으로 보낼 URL */
  getAuthorizeUrl(state: string): string;
  /** 콜백 code -> 토큰 */
  exchangeCode(code: string, state: string): Promise<SocialTokens>;
  /** 토큰 -> 프로필 */
  getProfile(tokens: SocialTokens): Promise<SocialProfile>;
}

export interface SocialProviderStatus {
  provider: SocialProvider;
  label: string;
  /** 실제 연동 키가 모두 설정되어 사용 가능한 상태인지 */
  ready: boolean;
  /** 아직 없는 설정값 */
  missing: string[];
}

function configOf(provider: SocialProvider) {
  return provider === 'kakao' ? env.social.kakao : env.social.naver;
}

export function socialProviderStatus(provider: SocialProvider): SocialProviderStatus {
  const cfg = configOf(provider);
  const missing: string[] = [];
  if (!cfg.clientId) missing.push(provider === 'kakao' ? 'KAKAO_CLIENT_ID' : 'NAVER_CLIENT_ID');
  if (!cfg.clientSecret && provider === 'naver') missing.push('NAVER_CLIENT_SECRET');
  if (!cfg.redirectUri) missing.push(provider === 'kakao' ? 'KAKAO_REDIRECT_URI' : 'NAVER_REDIRECT_URI');

  return {
    provider,
    label: SOCIAL_LABEL[provider],
    ready: missing.length === 0,
    missing,
  };
}

export function allSocialProviderStatus(): SocialProviderStatus[] {
  return SOCIAL_PROVIDERS.map(socialProviderStatus);
}

export class SocialNotConfiguredError extends Error {
  constructor(public provider: SocialProvider, public missing: string[]) {
    super(`${SOCIAL_LABEL[provider]} 간편 로그인이 아직 연동되지 않았습니다.`);
    this.name = 'SocialNotConfiguredError';
  }
}

// ---------------------------------------------------------------------------
// 실연동 (2026-12-17 점검 F-4). 두 공급자 모두 공개 OAuth 2.0 규격이다. 키(앱 등록)만 넣으면 동작한다.
//  - 카카오: https://developers.kakao.com/docs/latest/ko/kakaologin/rest-api
//      인가  GET  https://kauth.kakao.com/oauth/authorize?response_type=code&client_id&redirect_uri&state
//      토큰  POST https://kauth.kakao.com/oauth/token (form: grant_type=authorization_code, client_id, redirect_uri, code, [client_secret])
//      사용자 GET  https://kapi.kakao.com/v2/user/me  (Bearer) → { id, kakao_account: { email, profile: { nickname } } }
//  - 네이버: https://developers.naver.com/docs/login/api/api.md
//      인가  GET  https://nid.naver.com/oauth2.0/authorize?response_type=code&client_id&redirect_uri&state
//      토큰  POST https://nid.naver.com/oauth2.0/token (form: grant_type=authorization_code, client_id, client_secret, code, state)
//      사용자 GET  https://openapi.naver.com/v1/nid/me (Bearer) → { resultcode: '00', response: { id, email, name } }
// 토큰·비밀은 오류 문구에 싣지 않는다. 접근 토큰은 프로필을 읽는 데만 쓰고 저장하지 않는다.
// ---------------------------------------------------------------------------

const SOCIAL_TIMEOUT_MS = 10_000;

export class SocialApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code: string | null = null) {
    super(message);
    this.name = 'SocialApiError';
  }
}

async function socialFetch(url: string, init: RequestInit, what: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS) });
  } catch (e) {
    throw new SocialApiError(`${what}: 공급자에 연결하지 못했습니다(${(e as Error).name}).`, 0, 'NETWORK');
  }
  let body: Record<string, unknown> = {};
  try {
    const t = await res.text();
    body = t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    body = {};
  }
  // 네이버 토큰 API 는 오류도 200 으로 돌려주고 본문에 error 를 싣는다.
  if (!res.ok || typeof body.error === 'string') {
    const code = typeof body.error === 'string' ? body.error : body.code != null ? String(body.code) : null;
    const desc = typeof body.error_description === 'string' ? body.error_description : typeof body.msg === 'string' ? body.msg : `HTTP ${res.status}`;
    throw new SocialApiError(`${what} 실패: ${desc}`.slice(0, 200), res.status, code);
  }
  return body;
}

function formBody(params: Record<string, string | undefined>): URLSearchParams {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v);
  return p;
}

const FORM_HEADERS = { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' };

export const kakaoAuthAdapter: SocialAuthAdapter = {
  info() {
    const s = socialProviderStatus('kakao');
    return { provider: 'kakao', mode: 'live', missingCredentials: s.missing };
  },
  getAuthorizeUrl(state) {
    const cfg = env.social.kakao;
    const q = new URLSearchParams({ response_type: 'code', client_id: cfg.clientId, redirect_uri: cfg.redirectUri, state });
    return `https://kauth.kakao.com/oauth/authorize?${q.toString()}`;
  },
  async exchangeCode(code) {
    const cfg = env.social.kakao;
    const body = await socialFetch(
      'https://kauth.kakao.com/oauth/token',
      {
        method: 'POST',
        headers: FORM_HEADERS,
        body: formBody({ grant_type: 'authorization_code', client_id: cfg.clientId, redirect_uri: cfg.redirectUri, code, client_secret: cfg.clientSecret || undefined }),
      },
      '카카오 토큰 발급',
    );
    const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
    if (!accessToken) throw new SocialApiError('카카오 토큰 발급 응답에 접근 토큰이 없습니다.', 200, 'NO_TOKEN');
    const expiresIn = Number(body.expires_in);
    return {
      accessToken,
      refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : undefined,
    };
  },
  async getProfile(tokens) {
    const body = await socialFetch(
      'https://kapi.kakao.com/v2/user/me',
      { method: 'GET', headers: { Authorization: `Bearer ${tokens.accessToken}`, ...FORM_HEADERS } },
      '카카오 사용자 정보 조회',
    );
    const id = body.id != null ? String(body.id) : '';
    if (!id) throw new SocialApiError('카카오 사용자 정보에 회원번호가 없습니다.', 200, 'NO_ID');
    const account = (body.kakao_account ?? {}) as Record<string, unknown>;
    const profile = (account.profile ?? {}) as Record<string, unknown>;
    // 이메일은 "유효·인증된" 경우에만 쓴다(카카오 문서 권장). 아니면 비운다.
    const emailOk = account.is_email_valid !== false && account.is_email_verified !== false;
    return {
      provider: 'kakao',
      providerUserId: id,
      email: emailOk && typeof account.email === 'string' ? account.email : undefined,
      name: typeof profile.nickname === 'string' ? profile.nickname : undefined,
    };
  },
};

export const naverAuthAdapter: SocialAuthAdapter = {
  info() {
    const s = socialProviderStatus('naver');
    return { provider: 'naver', mode: 'live', missingCredentials: s.missing };
  },
  getAuthorizeUrl(state) {
    const cfg = env.social.naver;
    const q = new URLSearchParams({ response_type: 'code', client_id: cfg.clientId, redirect_uri: cfg.redirectUri, state });
    return `https://nid.naver.com/oauth2.0/authorize?${q.toString()}`;
  },
  async exchangeCode(code, state) {
    const cfg = env.social.naver;
    const body = await socialFetch(
      'https://nid.naver.com/oauth2.0/token',
      {
        method: 'POST',
        headers: FORM_HEADERS,
        body: formBody({ grant_type: 'authorization_code', client_id: cfg.clientId, client_secret: cfg.clientSecret, code, state }),
      },
      '네이버 토큰 발급',
    );
    const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
    if (!accessToken) throw new SocialApiError('네이버 토큰 발급 응답에 접근 토큰이 없습니다.', 200, 'NO_TOKEN');
    const expiresIn = Number(body.expires_in);
    return {
      accessToken,
      refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : undefined,
    };
  },
  async getProfile(tokens) {
    const body = await socialFetch(
      'https://openapi.naver.com/v1/nid/me',
      { method: 'GET', headers: { Authorization: `Bearer ${tokens.accessToken}` } },
      '네이버 사용자 정보 조회',
    );
    if (body.resultcode !== undefined && String(body.resultcode) !== '00') {
      throw new SocialApiError(`네이버 사용자 정보 조회 실패: ${String(body.message ?? body.resultcode)}`.slice(0, 200), 200, String(body.resultcode));
    }
    const r = (body.response ?? {}) as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id : '';
    if (!id) throw new SocialApiError('네이버 사용자 정보에 식별자가 없습니다.', 200, 'NO_ID');
    return {
      provider: 'naver',
      providerUserId: id,
      email: typeof r.email === 'string' ? r.email : undefined,
      name: typeof r.name === 'string' ? r.name : typeof r.nickname === 'string' ? r.nickname : undefined,
    };
  },
};

/**
 * 소셜 로그인 어댑터. 키가 없으면 예외를 던져, 준비되지 않은 연동이 성공한 것처럼 보이지 않게 한다.
 * 현재 쓰는 곳은 **기관 후원 회원 로그인**(/donate/[code]/social)뿐이다. 통합 계정(관리자·기관·통합 후원자)의
 * 소셜 로그인은 계정 연결 정책이 정해지지 않아 열지 않는다(/api/auth/social 이 "준비 중" 으로 돌려보낸다).
 */
export function getSocialAdapter(provider: SocialProvider): SocialAuthAdapter {
  const status = socialProviderStatus(provider);
  if (!status.ready) {
    throw new SocialNotConfiguredError(provider, status.missing);
  }
  return provider === 'kakao' ? kakaoAuthAdapter : naverAuthAdapter;
}
