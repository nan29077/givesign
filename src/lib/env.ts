/**
 * 환경변수 로더.
 * - 모든 외부 연동 키는 여기서만 읽는다.
 * - 값이 없을 때 임의 기본값으로 "성공 처리"하지 않고, mock 모드로 명시 전환한다.
 */

function str(key: string, fallback = ''): string {
  const v = process.env[key];
  return v === undefined || v === '' ? fallback : v;
}

function bool(key: string, fallback = false): boolean {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function num(key: string, fallback: number): number {
  // 빈 값("")은 0 이 아니라 기본값이다(2026-12-17 점검 F-7 — 예시 설정을 복사해 빈 칸으로 두면 유효시간 0초 등이 됐다).
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

export type ProviderMode = 'mock' | string;

export type AppEnv = 'local' | 'staging' | 'prod';


const NODE_ENV = str('NODE_ENV', 'development');

/** dev/stage 같은 흔한 표기도 받아 준다. */
const APP_ENV_ALIASES: Record<string, AppEnv> = {
  local: 'local',
  dev: 'staging',
  development: 'staging',
  stage: 'staging',
  staging: 'staging',
  prod: 'prod',
  production: 'prod',
};

/**
 * APP_ENV 결정 규칙 (fail-closed).
 *
 * - 명시적으로 지정한 값이 있으면 그 값을 따른다.
 *   (로컬에서 `npm run build && npm run start` 로 미리보기를 돌리는 경우가 있으므로
 *    NODE_ENV=production 만으로 prod 로 단정하면 정상적인 로컬 검수가 막힌다)
 * - **미설정이거나 오타** 면 안전한 쪽으로 판정한다:
 *   NODE_ENV=production → 'prod', 그 외 → 'local'.
 *   즉 배포 시 APP_ENV 를 빠뜨려도 테스트 로그인·MO 시뮬레이터·개발 아웃박스가 열리지 않는다.
 */
function resolveAppEnv(): AppEnv {
  const raw = str('APP_ENV', '').trim().toLowerCase();
  const known = APP_ENV_ALIASES[raw];
  if (known) return known;
  return NODE_ENV === 'production' ? 'prod' : 'local';
}

const APP_ENV = resolveAppEnv();
const IS_LOCAL = APP_ENV === 'local';

/**
 * PIN 완료 콜백의 "성공 코드" 기본값.
 *
 * 계약 전 mock 검수를 돌리기 위한 값이다. 실제 결제사 규격의 성공 코드로 반드시 교체해야 하며,
 * 이 값이 그대로 남아 있는 채로 운영에 나가면 결제사가 어떤 코드를 보내든 'OK'/'SUCCESS' 같은
 * 흔한 문자열만 맞추면 승인(출금)이 실행된다. 그래서 운영 부팅 점검에서 이 기본값을 거부한다.
 */
const DEFAULT_PIN_SUCCESS_CODES = '0000,OK,SUCCESS,MOCK';
/** 어떤 환경에서도 실제 결제 성공으로 인정하면 안 되는 코드(mock 전용). */
const MOCK_ONLY_PIN_CODES = ['MOCK'];

/**
 * PIN 완료 콜백의 성공 코드 목록을 정한다.
 *
 * 운영 부팅 점검만으로는 스테이징(실결제사 + 실제 빌키) 검수 환경을 막지 못한다. 그래서
 * 결제사가 mock 이 아니면 **환경과 무관하게**
 *  - mock 전용 코드(MOCK)를 뺀다.
 *  - 성공 코드를 명시하지 않았으면 기본값('0000,OK,SUCCESS,MOCK')을 쓰지 않고 빈 목록으로 둔다
 *    (모든 콜백이 인증 실패가 되어 승인이 실행되지 않는다 — fail-closed).
 */
export function resolvePinSuccessCodes(provider: string, raw: string | undefined): string[] {
  const explicit = raw !== undefined && raw.trim() !== '';
  if (provider !== 'mock' && !explicit) return [];
  const codes = (explicit ? raw! : DEFAULT_PIN_SUCCESS_CODES)
    .split(',')
    .map((v) => v.trim().toUpperCase())
    .filter(Boolean);
  return provider === 'mock' ? codes : codes.filter((c) => !MOCK_ONLY_PIN_CODES.includes(c));
}

/**
 * 헥토 PIN 인증창 발급이 아직 mock 구현인지 여부.
 *
 * `src/server/adapters/payment/hecto.ts` 의 `requestPinLink()` 는 연동규격서를 받지 못해
 * 기브싸인 내부 모의 PIN 화면 주소를 돌려주고 `mock: true` 를 세운다. 즉 결제사를 붙여도
 * **인증 단계만 우리 화면**이다. 실제 출금이 가능한 빌키를 든 채 인증만 모의로 통과시키는
 * 조합이므로 부팅 점검에서 막는다. 실연동을 완성하면 이 값을 false 로 바꾼다.
 *
 * env 모듈은 서버 어댑터를 import 할 수 없으므로(순환 참조) 여기에 상수로 둔다.
 */
const HECTO_PIN_LINK_IS_MOCK = true;

function isMockPinLink(): boolean {
  return HECTO_PIN_LINK_IS_MOCK;
}

/**
 * 운영/스테이징에서 반드시 있어야 하는 시크릿.
 * 로컬에서만 개발용 기본값을 허용하고, 그 외 환경에서는 모듈 로드 시점에 즉시 예외를 던진다.
 * (기본값으로 조용히 기동해 세션 위조·전화번호 해시 충돌이 발생하는 fail-open 을 막는다)
 */
function requiredSecret(key: string, devFallback: string): string {
  const v = process.env[key];
  if (v && v.trim() !== '') return v;
  if (IS_LOCAL) return devFallback;
  throw new Error(`[env] ${key} 가 설정되지 않았습니다. APP_ENV=${APP_ENV} 환경에서는 필수입니다.`);
}

export const env = {
  nodeEnv: NODE_ENV,
  appEnv: APP_ENV,
  baseUrl: str('APP_BASE_URL', 'http://localhost:3060'),
  timezone: str('APP_TIMEZONE', 'Asia/Seoul'),

  databaseUrl: str('DATABASE_URL'),
  directDatabaseUrl: str('DIRECT_DATABASE_URL'),

  redisUrl: str('REDIS_URL'),
  allowInMemoryFallback: bool('ALLOW_INMEMORY_FALLBACK', true),

  crypto: {
    provider: str('CRYPTO_PROVIDER', 'local') as 'local' | 'aws-kms',
    masterKey: str('CRYPTO_MASTER_KEY'),
    phoneHashSecret: requiredSecret('PHONE_HASH_SECRET', 'dev-only-phone-hmac-secret'),
    sessionSecret: requiredSecret('SESSION_SECRET', 'dev-only-session-secret'),
    awsRegion: str('AWS_REGION', 'ap-northeast-2'),
    kmsKeyId: str('AWS_KMS_KEY_ID'),
  },

  payment: {
    provider: str('PAYMENT_PROVIDER', 'mock') as ProviderMode,
    /** 헥토파이낸셜 상점아이디 (mercntId). */
    hectoMid: str('HECTO_MID'),
    hectoLicenseKey: str('HECTO_LICENSE_KEY'),
    /** custCi / trPrice 암호화용 AES-256 키 (32byte). */
    hectoAesKey: str('HECTO_AES_KEY'),
    /** 위변조 검증 해시키 (SHA256 signature 재료). */
    hectoHashKey: str('HECTO_HASH_KEY'),
    /**
     * 내통장결제(EzAuth) 호스트는 결제창과 서버 API 가 서로 다르다.
     * - UI(결제창/SettlePay.js): https://ezauth.settlebank.co.kr
     * - 서버 API(승인/빌키): https://ezauthapi.settlebank.co.kr:8081
     * 하나로 합치면 승인 요청이 결제창 호스트로 나가 전건 실패한다.
     */
    hectoAuthUiBase: str('HECTO_AUTH_UI_BASE', 'https://ezauth.settlebank.co.kr'),
    hectoAuthApiBase: str('HECTO_AUTH_API_BASE', 'https://ezauthapi.settlebank.co.kr:8081'),
    /** 결제 결과 콜백을 받을 자사 URL. 결제창 hash 재료(호스트)에도 사용된다. */
    hectoCallbackUrl: str('HECTO_CALLBACK_URL'),
    /** 헥토 공식 제한은 결제인증 후 10분. 그보다 짧게 운용한다. */
    confirmTtlSec: num('PAYMENT_CONFIRM_TTL_SEC', 300),
    /** 후원 금액 선택 링크 유효시간. 금액 선택 + PIN 입력을 한 화면에서 끝내는 시간이다. */
    selectTtlSec: num('PAYMENT_SELECT_TTL_SEC', 600),
    /** PIN 입력 링크 유효시간. 결제사 인증창 유효시간(10분)을 넘지 않게 잡는다. */
    pinTtlSec: num('PAYMENT_PIN_TTL_SEC', 300),
    /** PIN 완료 콜백 검증용 공유 비밀 (X-Pin-Secret). 실연동 시 결제사 서명 검증으로 대체한다. */
    pinCallbackSecret: str('PAYMENT_PIN_CALLBACK_SECRET'),
    /**
     * PIN 완료 콜백에서 "인증 성공"으로 인정할 결과코드 목록 (대문자, 콤마 구분).
     * 이 목록에 없는 코드는 인증 실패로 처리하고 승인(출금)을 실행하지 않는다.
     * 실연동 시 결제사 규격의 성공 코드로 교체한다.
     */
    pinSuccessCodes: resolvePinSuccessCodes(str('PAYMENT_PROVIDER', 'mock'), process.env.PAYMENT_PIN_SUCCESS_CODES),
    /**
     * PIN 완료 콜백을 보낼 수 있는 결제사 IP 허용목록 (콤마 구분).
     *
     * 공유 비밀(X-Pin-Secret) 하나만으로 막으면 비밀이 유출되는 순간 어디서든
     * "인증 성공" 통지를 만들어 출금을 일으킬 수 있다. 발신 IP 를 함께 봐서 2중으로 막는다.
     * 비어 있으면 로컬에서만 검사를 생략한다(운영에서는 부팅 점검이 설정을 요구한다).
     */
    pinCallbackIps: str('PIN_CALLBACK_IPS')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },

  emma: {
    /** EMMA(인포뱅크 온프레미스 에이전트) 연동 사용 여부. */
    enabled: bool('EMMA_ENABLED', false),
    /**
     * EMMA 전용 DB 접속 URL. 비우면 앱과 같은 DB(DATABASE_URL)를 쓴다.
     * EMMA 는 테이블·프로시저 생성 권한을 요구하므로 **분리를 권장**한다.
     */
    dbUrl: str('EMMA_DB_URL'),
    poolMax: num('EMMA_DB_POOL_MAX', 4),
    /**
     * 계약한 대표번호(숫자만).
     * 설정하면 이 대표번호로 들어온 수신만 처리한다. 한 EMMA 에 여러 서비스의 번호가 물린
     * 구성에서 서로의 문자를 가로채는 사고를 막는 안전판이다.
     */
    baseNumber: str('EMMA_MO_BASE_NUMBER'),
    /**
     * EMMA 이중화 인스턴스 ID(2자리). **이중화를 실제로 쓸 때만** 설정한다.
     * 값이 EMMA 설정과 다르면 MT 가 큐에 쌓이기만 하고 발송되지 않는다(emma/mt-sender.ts 주석 참고).
     */
    emmaId: str('EMMA_ID'),
    /** 폴링 1회에 가져올 최대 건수. */
    batchSize: num('EMMA_MO_BATCH_SIZE', 200),
    /** 선점된 채 이 시간(초)을 넘긴 건은 중단된 것으로 보고 되살린다. */
    staleSec: num('EMMA_MO_STALE_SEC', 300),
  },

  mo: {
    provider: str('MO_PROVIDER', 'mock') as ProviderMode,
    webhookSecret: str('MO_WEBHOOK_SECRET'),
    allowedIps: str('MO_ALLOWED_IPS')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    /** MTONET 050/MO 연동 값. */
    mtonetUserId: str('MTONET_USER_ID'),
    mtonetApiKey: str('MTONET_API_KEY'),

    /**
     * 이미 가입한 후원자의 MO 폭주 상한 (사회복지기관 × 전화번호 단위).
     *
     * MO 문자 1건마다 금액 선택 링크 MT 가 한 통 나간다. 같은 번호가 문자를 연달아 보내면
     * (오해·장난·단말 자동 재전송) 그만큼 문자가 나가고 비용이 청구된다.
     *
     * 1차 방어는 "직전 링크가 아직 유효하면 다시 보내지 않는다"(charge-flow 의 checkMoThrottle)로,
     * 사실상 링크 유효시간(PAYMENT_SELECT_TTL_SEC, 기본 10분)당 1건이 된다.
     * 여기 값은 그 위에 얹는 안전판이다. **정상 후원자가 닿을 수 없는 값**으로 잡아
     * 실수로 결제를 막지 않게 한다. 0 이면 상한을 쓰지 않는다.
     */
    chargeThrottleWindowSec: num('MO_CHARGE_THROTTLE_WINDOW_SEC', 1800),
    chargeThrottleMax: num('MO_CHARGE_THROTTLE_MAX', 10),
  },

  /** 문자 발송(MT). provider 는 mock | coolsms | emma 를 지원한다. */
  mt: {
    provider: str('MT_PROVIDER', 'mock') as ProviderMode,
    apiKey: str('MT_API_KEY'),
    apiSecret: str('MT_API_SECRET'),
    fromNumber: str('MT_FROM_NUMBER', '15880000'),
    /**
     * 사업자에 등록한 발신번호. 사업자 규격에서 부르는 이름이 sender 이므로 별도 변수로 받는다.
     * 미설정이면 기존 MT_FROM_NUMBER 를 그대로 쓴다 (두 값을 따로 관리하다 어긋나는 사고 방지).
     */
    senderNumber: str('MT_SENDER_NUMBER', str('MT_FROM_NUMBER', '15880000')),
  },

  /** 소셜 간편 로그인 (카카오 / 네이버). 키가 없으면 준비 중 상태로 표시된다. */
  social: {
    kakao: {
      clientId: str('KAKAO_CLIENT_ID'),
      clientSecret: str('KAKAO_CLIENT_SECRET'),
      redirectUri: str('KAKAO_REDIRECT_URI'),
    },
    naver: {
      clientId: str('NAVER_CLIENT_ID'),
      clientSecret: str('NAVER_CLIENT_SECRET'),
      redirectUri: str('NAVER_REDIRECT_URI'),
    },
  },

  /** 지급대행(정산금 이체) 연동 */
  payout: {
    provider: str('PAYOUT_PROVIDER', 'mock') as ProviderMode,
    apiBase: str('PAYOUT_API_BASE'),
    apiKey: str('PAYOUT_API_KEY'),
    /** 자동 지급 최소 금액(원). 이보다 적으면 다음 회차로 이월한다. */
    minAmount: num('PAYOUT_MIN_AMOUNT', 1000),
  },

  storage: {
    bucket: str('S3_BUCKET'),
    publicBase: str('S3_PUBLIC_BASE'),
  },

  /**
   * 정리 배치(/api/cron/cleanup) 호출용 공유 비밀.
   * 외부 스케줄러(AWS EventBridge Scheduler 등)가 Authorization: Bearer 로 보낸다.
   * 비어 있으면 로컬에서만 호출을 허용한다(fail-closed).
   */
  cron: {
    secret: str('CRON_SECRET'),
  },

  /**
   * 자동화(발굴 → 전환 → 관리 → 안내) 외부 연동.
   * 모두 어댑터 + mock 으로 먼저 완성하고, 심사·계약이 끝나는 순서대로 켠다.
   * 공급자 값이 mock 이면 화면에 mock 임을 표시하고 실제 발송·게시·서명은 일어나지 않는다(절대 규칙 2).
   */
  automation: {
    /** 카카오 알림톡 발송. 꺼져 있으면 모든 안내를 문자로 보낸다. */
    alimtalkEnabled: bool('ALIMTALK_ENABLED', false),
    /** mock | coolsms | emma (MT 사업자와 같은 곳의 알림톡 API) */
    alimtalkProvider: str('ALIMTALK_PROVIDER', 'mock') as ProviderMode,
    /** SNS 게시. 꺼져 있으면 승인된 콘텐츠를 내려받아 기관이 직접 올린다. */
    socialPublishEnabled: bool('SOCIAL_PUBLISH_ENABLED', false),
    /** mock | youtube·meta 실연동 (구글 API 감사·메타 앱 검수 후) */
    socialProvider: str('SOCIAL_PROVIDER', 'mock') as ProviderMode,
    /** 전자서명(페이싸인·모두싸인 등). 꺼져 있으면 동의 기록 약정서만 만든다. */
    esignEnabled: bool('ESIGN_ENABLED', false),
    /** mock | paysign | modusign */
    esignProvider: str('ESIGN_PROVIDER', 'mock') as ProviderMode,
    /** 콘텐츠 생성 공급자 (LLM·이미지·TTS). mock 은 기관 데이터로 서식 대본과 SVG 장면을 만든다. */
    contentProvider: str('CONTENT_PROVIDER', 'mock') as ProviderMode,
  },

  /**
   * 외부 연동 실공급자 키 (2026-11-06 7단계). 키가 비어 있으면 그 공급자는 호출하지 않고
   * `info().missingCredentials` 로 알린다(성공을 꾸미지 않는다).
   */
  integrations: {
    social: {
      /** 구글 OAuth 클라이언트 (유튜브 업로드·조회) */
      googleClientId: str('GOOGLE_CLIENT_ID'),
      googleClientSecret: str('GOOGLE_CLIENT_SECRET'),
      /** 메타 앱 (인스타그램 그래프 API·페이스북 페이지) */
      metaAppId: str('META_APP_ID'),
      metaAppSecret: str('META_APP_SECRET'),
      /** 그래프 API 버전. 2026-11 기준 최신 안정 버전 v26.0 (2026-07-29 출시) */
      metaGraphVersion: str('META_GRAPH_VERSION', 'v26.0'),
      /** 틱톡 Content Posting API */
      tiktokClientKey: str('TIKTOK_CLIENT_KEY'),
      tiktokClientSecret: str('TIKTOK_CLIENT_SECRET'),
      /** OAuth state 서명 비밀. 비어 있으면 어떤 플랫폼도 연결을 시작하지 않는다. */
      stateSecret: str('SOCIAL_OAUTH_STATE_SECRET'),
    },
    alimtalk: {
      /** 솔라피 키. 비우면 문자(coolsms=솔라피) 키 MT_API_KEY/MT_API_SECRET 를 그대로 쓴다(같은 계정). */
      apiKey: str('ALIMTALK_API_KEY', str('MT_API_KEY')),
      apiSecret: str('ALIMTALK_API_SECRET', str('MT_API_SECRET')),
    },
    mail: {
      /** mock | ses */
      provider: str('MAIL_PROVIDER', 'mock') as ProviderMode,
      from: str('MAIL_FROM'),
      sesRegion: str('SES_REGION', str('AWS_REGION', 'ap-northeast-2')),
      /** 비우면 AWS 표준 자격 증명 환경변수(AWS_ACCESS_KEY_ID 등)를 쓴다. 역할(IMDS) 자격 증명은 읽지 않는다. */
      sesAccessKeyId: str('SES_ACCESS_KEY_ID', str('AWS_ACCESS_KEY_ID')),
      sesSecretAccessKey: str('SES_SECRET_ACCESS_KEY', str('AWS_SECRET_ACCESS_KEY')),
      sesSessionToken: str('SES_SESSION_TOKEN', str('AWS_SESSION_TOKEN')),
    },
  },

  safety: {
    /** 금융사 서면승인 등록 전에는 DIRECT_TRIGGER 를 열지 않는다. */
    allowDirectTrigger: bool('ALLOW_DIRECT_TRIGGER', false),
    /** true 이면 실제 결제/실제 MT 발송을 차단한다. */
    safeMode: bool('SAFE_MODE', true),
  },
} as const;

/**
 * 구(舊) CONFIRM_LINK 경로(기브싸인 자체 확인 페이지)를 계속 쓸지 여부. **deprecated**
 *
 * 기본값 false — CONFIRM_LINK 모드는 결제사 PIN 인증 링크를 사용한다.
 * 되돌림(롤백)이 필요할 때만 ALLOW_LEGACY_CONFIRM_LINK=true 로 연다.
 *
 * `env` 객체가 아니라 함수로 노출하는 이유: 이 값은 운영 중 전환 가능한 스위치이고,
 * 테스트에서 두 경로를 모두 검증하려면 호출 시점에 읽어야 한다.
 */
export function allowLegacyConfirmLink(): boolean {
  return bool('ALLOW_LEGACY_CONFIRM_LINK', false);
}

/**
 * 결제 페이지 PC 웹 결제에서 구(舊) 즉시 결제를 계속 쓸지 여부. **deprecated**
 *
 * 기본값 false — 웹 결제도 결제사 PIN 인증 링크를 문자로 보내고, PIN 입력 후에 결제된다.
 * 되돌림(롤백)이 필요할 때만 ALLOW_LEGACY_WEB_INSTANT_PAY=true 로 연다.
 * (allowLegacyConfirmLink 와 같은 이유로 함수로 노출한다)
 */
export function allowLegacyWebInstantPay(): boolean {
  return bool('ALLOW_LEGACY_WEB_INSTANT_PAY', false);
}

export const isProd = env.appEnv === 'prod';
/** 개발 전용 기능(테스트 로그인, MO 시뮬레이터, 개발 아웃박스)을 열어도 되는 환경인지. */
export const isLocal = env.appEnv === 'local';

/**
 * 실물 상품·배송·문서 상품 기능 노출 여부.
 * 메시지페이에서 넘어온 기능으로 코드는 유지하되, 사회복지기관 콘솔·공개 화면에서는 기본으로 숨긴다.
 */
export function featureGoodsEnabled(): boolean {
  return process.env.FEATURE_GOODS === 'true';
}

/** 자원봉사 접수·관리 기능 (기본 켜짐). FEATURE_VOLUNTEER=false 로 메뉴·라우트를 닫는다. */
export function featureVolunteerEnabled(): boolean {
  return process.env.FEATURE_VOLUNTEER !== 'false';
}

/** 콘텐츠 자동 생성·승인 기능 (기본 켜짐). FEATURE_CONTENT=false 로 메뉴·라우트를 닫는다. */
export function featureContentEnabled(): boolean {
  return process.env.FEATURE_CONTENT !== 'false';
}

/**
 * LLM 공급자 설정. 호출할 때마다 읽는다(테스트·운영 전환 시 프로세스 재시작 없이 반영).
 *  - LLM_PROVIDER = mock | anthropic | openai (기본 mock — 외부 호출 없음, 결정적 응답)
 *  - LLM_MODEL    : anthropic 기본 claude-sonnet-5-5, openai 는 기본값 없음(필수)
 *  - 키가 없으면 호출하지 않는다(missingCredentials 로 알린다).
 */
export function llmConfig() {
  const provider = (str('LLM_PROVIDER', 'mock').toLowerCase()) as 'mock' | 'anthropic' | 'openai' | string;
  const model = str('LLM_MODEL', provider === 'anthropic' ? 'claude-sonnet-5-5' : provider === 'mock' ? 'mock' : '');
  return {
    provider,
    model,
    anthropicKey: str('ANTHROPIC_API_KEY'),
    openaiKey: str('OPENAI_API_KEY'),
    /** 1천 토큰당 원 (입력·출력). 비우면 0 — 비용을 지어내지 않고 0 으로 남긴다. */
    krwPer1kInput: num('LLM_KRW_PER_1K_INPUT', 0),
    krwPer1kOutput: num('LLM_KRW_PER_1K_OUTPUT', 0),
    timeoutMs: num('LLM_TIMEOUT_MS', 60_000),
    /** AI 초안 기관당 분당 호출 수 */
    draftPerMinute: num('AI_DRAFT_PER_MINUTE', 6),
  };
}

/**
 * 콘텐츠 대본 공급자. CONTENT_PROVIDER=llm 이면 LLM_PROVIDER 의 LLM 이 대본·플랫폼별 캡션을 쓴다.
 * (호환: CONTENT_PROVIDER=anthropic|openai 는 llm + 그 공급자로 본다.) 그 밖의 값은 mock.
 */
export function contentProviderConfig(): { mode: 'mock' | 'llm'; llmProvider: string | null } {
  const v = str('CONTENT_PROVIDER', 'mock').toLowerCase();
  if (v === 'llm') return { mode: 'llm', llmProvider: null };
  if (v === 'anthropic' || v === 'openai') return { mode: 'llm', llmProvider: v };
  return { mode: 'mock', llmProvider: null };
}

/** 영상 조립(ffmpeg) 실행 파일. 비우면 영상을 만들지 않는다. */
export function ffmpegPath(): string {
  return str('FFMPEG_PATH');
}

/** 장면 이미지 번들 한글 글꼴(assets/fonts) 사용 여부. GIVESIGN_BUNDLED_FONTS=off 로 끈다(2026-11-12 점검). */
export function bundledFontsEnabled(): boolean {
  return str('GIVESIGN_BUNDLED_FONTS').toLowerCase() !== 'off';
}

/**
 * 계약이 필요한 연동(2026-11-13 5차 L) — 본인인증·시점확인·카드 결제·계좌 거래내역 조회.
 * 모두 꺼짐·mock 기본이다. 호출할 때마다 읽는다(테스트·운영 전환 시 재시작 없이 반영).
 * 실연동 공급자 값(pass·nice 등)은 규격 수령 전이라 구현이 없다 — 지정하면 운영 부팅을 막는다(contractBootProblems).
 */
export function contractIntegrations() {
  return {
    /** mock | pass | nice */
    identityProvider: str('IDENTITY_PROVIDER', 'mock').toLowerCase(),
    identityRequired: {
      receipt: bool('IDENTITY_REQUIRED_FOR_RECEIPT', false),
      esign: bool('IDENTITY_REQUIRED_FOR_ESIGN', false),
      recurring: bool('IDENTITY_REQUIRED_FOR_RECURRING', false),
    },
    /** mock (실연동 없음) */
    timestampProvider: str('TIMESTAMP_PROVIDER', 'mock').toLowerCase(),
    cardEnabled: bool('CARD_PAYMENT_ENABLED', false),
    /** mock | (계약 PG 코드 — 규격 수령 후) */
    cardProvider: str('CARD_PROVIDER', 'mock').toLowerCase(),
    bankFeedEnabled: bool('BANK_FEED_ENABLED', false),
    /** mock | (오픈뱅킹·펌뱅킹 기관 코드 — 계약 후) */
    bankFeedProvider: str('BANK_FEED_PROVIDER', 'mock').toLowerCase(),
    /** MO 확인 화면 "지난번 방법으로 후원" 바로가기(화면 단계만 줄인다 — PIN 규칙 그대로) */
    moQuickRepeat: bool('MO_QUICK_REPEAT_ENABLED', false),
    /** 관계 안내(광고성) 무료 수신 거부 080 번호. 비어 있으면 수신 거부 링크만 붙는다. */
    relationshipOptOut080: str('RELATIONSHIP_OPTOUT_080'),
  };
}

/** 지금 구현된 공급자(규격을 받아 만든 것). 여기 없는 값은 "규격 수령 후 구현" 이다. */
const IMPLEMENTED_CONTRACT_PROVIDERS = { identity: ['mock'], timestamp: ['mock'], card: ['mock'], bankFeed: ['mock'] } as const;

/**
 * 계약 연동 부팅 점검(운영). 켰는데 mock 이거나, 구현되지 않은 공급자를 지정하면 문제로 올린다.
 * 함수로 따로 둔 이유: 테스트가 env 를 바꿔 가며 직접 확인한다.
 */
export function contractBootProblems(): string[] {
  const c = contractIntegrations();
  const problems: string[] = [];
  const impl = (k: keyof typeof IMPLEMENTED_CONTRACT_PROVIDERS, v: string) => (IMPLEMENTED_CONTRACT_PROVIDERS[k] as readonly string[]).includes(v);
  const anyIdentity = c.identityRequired.receipt || c.identityRequired.esign || c.identityRequired.recurring;
  if (anyIdentity && c.identityProvider === 'mock') {
    problems.push('IDENTITY_REQUIRED_FOR_* 를 켰는데 IDENTITY_PROVIDER 가 mock 입니다. (모의 본인인증은 실제 본인 확인이 아닙니다)');
  }
  if (!impl('identity', c.identityProvider)) problems.push(`IDENTITY_PROVIDER=${c.identityProvider} 는 아직 구현되지 않았습니다(규격 수령 후 구현).`);
  if (!impl('timestamp', c.timestampProvider)) problems.push(`TIMESTAMP_PROVIDER=${c.timestampProvider} 는 아직 구현되지 않았습니다(시점확인 미연동).`);
  if (c.cardEnabled && c.cardProvider === 'mock') problems.push('CARD_PAYMENT_ENABLED=true 인데 CARD_PROVIDER 가 mock 입니다. (모의 카드 결제는 실제 승인이 아닙니다)');
  if (!impl('card', c.cardProvider)) problems.push(`CARD_PROVIDER=${c.cardProvider} 는 아직 구현되지 않았습니다(카드 PG 규격 수령 후 구현).`);
  if (c.bankFeedEnabled && c.bankFeedProvider === 'mock') problems.push('BANK_FEED_ENABLED=true 인데 BANK_FEED_PROVIDER 가 mock 입니다. (계좌 거래내역을 실제로 조회하지 않습니다)');
  if (!impl('bankFeed', c.bankFeedProvider)) problems.push(`BANK_FEED_PROVIDER=${c.bankFeedProvider} 는 아직 구현되지 않았습니다(오픈뱅킹·펌뱅킹 계약 후 구현).`);
  return problems;
}

/** 운영 배포 전 반드시 통과해야 하는 환경 점검 */
export function assertProductionSafety(): string[] {
  const problems: string[] = [];
  if (!isProd) return problems;
  if (env.crypto.provider !== 'aws-kms') problems.push('운영에서는 CRYPTO_PROVIDER=aws-kms 여야 합니다.');
  // KMS 키 ID 가 없으면 provider 주입이 실패해 암호화가 전건 예외가 된다.
  if (env.crypto.provider === 'aws-kms' && !env.crypto.kmsKeyId) {
    problems.push('CRYPTO_PROVIDER=aws-kms 인데 AWS_KMS_KEY_ID 가 비어 있습니다.');
  }
  // 2026-12-17 점검 F-10: KMS 로 감싼 데이터키(부팅 때 풀어 쓴다). 형식 검사는 crypto-provider.ts 가 부팅 때 한다.
  if (env.crypto.provider === 'aws-kms' && (!str('CRYPTO_KMS_DATA_KEYS') || !str('CRYPTO_KMS_ACTIVE_KEY_ID'))) {
    problems.push('CRYPTO_PROVIDER=aws-kms 인데 CRYPTO_KMS_DATA_KEYS 또는 CRYPTO_KMS_ACTIVE_KEY_ID 가 비어 있습니다. (npx tsx tools/kms-data-key.ts)');
  }
  if (env.crypto.sessionSecret.startsWith('dev-only')) problems.push('SESSION_SECRET 이 기본값입니다.');
  // 정기후원·자동정산 배치는 CRON_SECRET 이 없으면 운영에서 401 로 조용히 멈춘다.
  if (!env.cron.secret) problems.push('CRON_SECRET 이 비어 있습니다. (정기후원·자동정산 배치가 실행되지 않습니다)');
  if (env.crypto.phoneHashSecret.startsWith('dev-only')) problems.push('PHONE_HASH_SECRET 이 기본값입니다.');
  if (env.allowInMemoryFallback) problems.push('운영에서는 ALLOW_INMEMORY_FALLBACK=false 여야 합니다.');
  // EMMA 는 HTTP 웹훅을 쓰지 않고 DB 폴링으로 붙는다(/api/cron/emma-mo).
  // 그 구성에서는 MO 웹훅 설정이 아예 필요 없으므로 요구하지 않는다.
  if (!env.emma.enabled) {
    if (env.mo.allowedIps.length === 0) problems.push('MO_ALLOWED_IPS 가 비어 있습니다.');
    if (!env.mo.webhookSecret) problems.push('MO_WEBHOOK_SECRET 이 비어 있습니다.');
  } else if (!env.cron.secret) {
    // EMMA 폴링은 크론 비밀로만 보호된다. 비어 있으면 폴링이 전건 401 로 막혀 수신이 멈춘다.
    problems.push('EMMA_ENABLED=true 인데 CRON_SECRET 이 비어 있습니다. (MO 폴링이 전건 거절됩니다)');
  }
  // 비어 있으면 PIN 완료 콜백이 전건 거절되어 결제가 영원히 완료되지 않는다.
  if (!env.payment.pinCallbackSecret) problems.push('PAYMENT_PIN_CALLBACK_SECRET 이 비어 있습니다.');
  // 공유 비밀 하나가 유출되면 임의의 출금 통지를 만들 수 있다. 발신 IP 로 2중 방어한다.
  if (env.payment.pinCallbackIps.length === 0) {
    problems.push('PIN_CALLBACK_IPS 가 비어 있습니다. (결제사 발신 IP 허용목록은 운영에서 필수입니다)');
  }
  // 기본 성공 코드('0000,OK,SUCCESS,MOCK')는 mock 검수용이다. 그대로 두면 결제사가 실패를
  // 통지해도 흔한 문자열 하나만 맞으면 승인이 실행된다. 실제 규격 코드로 교체해야 한다.
  if (!process.env.PAYMENT_PIN_SUCCESS_CODES || process.env.PAYMENT_PIN_SUCCESS_CODES.trim() === '') {
    problems.push(
      'PAYMENT_PIN_SUCCESS_CODES 가 설정되지 않았습니다. 운영에서는 결제사 규격의 실제 성공 코드를 지정해야 합니다.',
    );
  }
  // 실결제사에서는 mock 코드가 자동으로 빠지지만(resolvePinSuccessCodes), 설정값 자체도 고치도록 알린다.
  const mockCodes = (process.env.PAYMENT_PIN_SUCCESS_CODES ?? '')
    .split(',')
    .map((v) => v.trim().toUpperCase())
    .filter((c) => MOCK_ONLY_PIN_CODES.includes(c));
  if (mockCodes.length > 0) {
    problems.push(`PAYMENT_PIN_SUCCESS_CODES 에 mock 전용 코드가 남아 있습니다: ${mockCodes.join(', ')}`);
  }
  if (env.payment.provider === 'mock') problems.push('PAYMENT_PROVIDER 가 mock 입니다.');
  // 외부 연동을 켰는데 공급자가 mock 이면 "보냈다·게시했다·서명받았다" 고 보이지만 아무 일도 일어나지 않는다.
  if (env.automation.alimtalkEnabled && env.automation.alimtalkProvider === 'mock') {
    problems.push('ALIMTALK_ENABLED=true 인데 ALIMTALK_PROVIDER 가 mock 입니다.');
  }
  if (env.automation.socialPublishEnabled && env.automation.socialProvider === 'mock') {
    problems.push('SOCIAL_PUBLISH_ENABLED=true 인데 SOCIAL_PROVIDER 가 mock 입니다.');
  }
  if (env.automation.esignEnabled && env.automation.esignProvider === 'mock') {
    problems.push('ESIGN_ENABLED=true 인데 ESIGN_PROVIDER 가 mock 입니다.');
  }
  // 콘텐츠 대본을 LLM 으로 쓰도록 했는데 LLM 이 mock 이면 서식 문장이 'AI 대본' 처럼 보인다.
  if (contentProviderConfig().mode === 'llm' && !contentProviderConfig().llmProvider && llmConfig().provider === 'mock') {
    problems.push('CONTENT_PROVIDER=llm 인데 LLM_PROVIDER 가 mock 입니다.');
  }
  problems.push(...integrationBootProblems());
  problems.push(...contractBootProblems()); // 2026-11-13 5차 L: 본인인증·시점확인·카드·계좌 조회
  problems.push(...providerValueProblems()); // 2026-12-17 점검 F-3: 오타·미구현 공급자 값
  // 결제사(헥토)를 붙였는데 PIN 인증만 mock 으로 남아 있으면, 실제 출금이 가능한 빌키를 든 채
  // 인증 단계만 모의 화면으로 통과시키게 된다. 조합 자체를 막는다.
  if (env.payment.provider === 'hecto' && isMockPinLink()) {
    problems.push(
      'PAYMENT_PROVIDER=hecto 인데 PIN 인증 링크가 아직 mock 구현입니다. ' +
        '(src/server/adapters/payment/hecto.ts 의 requestPinLink 실연동을 완료하고 ' +
        'src/lib/env.ts 의 HECTO_PIN_LINK_IS_MOCK 을 false 로 바꾸십시오)',
    );
  }
  // 문자 수신·발신이 mock 이면 결제 요청을 아예 못 받거나, 링크 문자가 나가지 않는다.
  if (env.mo.provider === 'mock' && !env.emma.enabled) problems.push('MO_PROVIDER 가 mock 입니다.');
  if (env.mt.provider === 'mock') problems.push('MT_PROVIDER 가 mock 입니다. (링크 문자가 실제로 발송되지 않습니다)');
  // 2026-12-17 점검 F-3: 실사업자를 골랐는데 키가 없으면 모든 문자가 "설정 없음" 으로 실패한다(결제 링크·인증번호 포함).
  if (env.mt.provider === 'coolsms' && (!env.mt.apiKey || !env.mt.apiSecret)) {
    problems.push('MT_PROVIDER=coolsms 인데 MT_API_KEY 또는 MT_API_SECRET 이 비어 있습니다. (모든 문자 발송이 실패합니다)');
  }
  if (env.mt.provider === 'emma' && !env.emma.enabled) {
    problems.push('MT_PROVIDER=emma 인데 EMMA_ENABLED 가 꺼져 있습니다. (모든 문자 발송이 실패합니다)');
  }
  // 발신번호 기본값(15880000)은 형식만 맞춘 자리표시자다. 그대로 두면 사업자에 등록되지 않은
  // 번호로 발송을 시도해 전건 실패하거나, 남의 번호로 문자가 나간다.
  if (!process.env.MT_FROM_NUMBER || process.env.MT_FROM_NUMBER.trim() === '') {
    problems.push('MT_FROM_NUMBER 가 설정되지 않았습니다. (기본값 15880000 은 자리표시자입니다)');
  }
  if (env.mt.fromNumber === '15880000' || env.mt.senderNumber === '15880000') {
    problems.push('MT 발신번호가 기본값(15880000) 그대로입니다. 사업자에 등록한 발신번호로 바꿔 주세요.');
  }
  // SAFE_MODE 기본값이 true 라, 운영 배포에서 이 값을 빠뜨리면 결제·문자 어댑터가
  // 조용히 mock 으로 바뀐다. 아무에게도 청구하지 않고 "결제 완료" 문자가 나가고,
  // 며칠 뒤 자동 정산이 실재하지 않는 결제에 대해 사회복지기관에 실제 이체를 한다.
  if (env.safety.safeMode) {
    problems.push('운영에서는 SAFE_MODE=false 여야 합니다. (true 이면 결제·문자가 mock 으로 대체됩니다)');
  }
  if (env.payout.provider === 'mock') {
    problems.push(
      'PAYOUT_PROVIDER 가 mock 입니다. mock 지급대행은 이체 없이 정산을 완료 처리합니다. ' +
        '(지급대행 계약 전이면 PAYOUT_PROVIDER=manual — 자동 이체 없이 지급 파일로 보냅니다)',
    );
  }
  // 되돌림용 스위치들은 운영에서 열려 있으면 안 된다.
  if (allowLegacyWebInstantPay()) {
    problems.push('운영에서는 ALLOW_LEGACY_WEB_INSTANT_PAY=false 여야 합니다.');
  }
  if (!env.redisUrl) {
    problems.push('REDIS_URL 이 비어 있습니다. (속도 제한·재전송 방어·배치 잠금이 동작하지 않습니다)');
  }
  if (!env.baseUrl.startsWith('https://')) problems.push('운영에서는 APP_BASE_URL 이 https 여야 합니다.');
  // 로컬 디스크 저장은 다중 인스턴스에서 이미지가 안 보이고 재배포 때 사라진다.
  if ((process.env.STORAGE_DRIVER ?? 'local').toLowerCase() !== 's3') {
    problems.push('운영에서는 STORAGE_DRIVER=s3 여야 합니다. (로컬 디스크 저장은 재배포 시 이미지가 사라집니다)');
  } else if (!process.env.S3_BUCKET) {
    problems.push('STORAGE_DRIVER=s3 인데 S3_BUCKET 이 비어 있습니다.');
  }
  if (env.payment.provider !== 'mock') {
    if (!env.payment.hectoMid) problems.push('HECTO_MID 가 비어 있습니다.');
    if (!env.payment.hectoHashKey) problems.push('HECTO_HASH_KEY 가 비어 있습니다.');
    if (!env.payment.hectoAesKey) problems.push('HECTO_AES_KEY 가 비어 있습니다.');
    if (env.payment.hectoAuthUiBase === env.payment.hectoAuthApiBase) {
      problems.push('HECTO_AUTH_UI_BASE 와 HECTO_AUTH_API_BASE 는 서로 다른 호스트여야 합니다.');
    }
  }
  return problems;
}

/**
 * 7단계 외부 연동 실공급자 부팅 점검(운영). 켠 실공급자의 필수 키가 비어 있으면 문제로 올린다.
 * 함수로 따로 둔 이유: 테스트가 env 를 바꿔 가며 직접 확인한다(assertProductionSafety 는 운영에서만 돈다).
 */
export function integrationBootProblems(): string[] {
  const problems: string[] = [];
  const s = env.integrations.social;
  if (env.automation.socialProvider !== 'mock') {
    if (!s.stateSecret) problems.push('SOCIAL_PROVIDER 가 실연동인데 SOCIAL_OAUTH_STATE_SECRET 이 비어 있습니다. (SNS 계정 연결을 시작할 수 없습니다)');
    const pairs: Array<[string, string, string, string]> = [
      ['GOOGLE_CLIENT_ID', s.googleClientId, 'GOOGLE_CLIENT_SECRET', s.googleClientSecret],
      ['META_APP_ID', s.metaAppId, 'META_APP_SECRET', s.metaAppSecret],
      ['TIKTOK_CLIENT_KEY', s.tiktokClientKey, 'TIKTOK_CLIENT_SECRET', s.tiktokClientSecret],
    ];
    for (const [ka, va, kb, vb] of pairs) {
      if (Boolean(va) !== Boolean(vb)) problems.push(`${va ? kb : ka} 가 비어 있습니다. (${ka}·${kb} 는 함께 넣어야 합니다)`);
    }
    if (env.automation.socialPublishEnabled && !pairs.some(([, va, , vb]) => va && vb)) {
      problems.push('SOCIAL_PUBLISH_ENABLED=true · SOCIAL_PROVIDER 실연동인데 어떤 플랫폼 키도 없습니다. (GOOGLE_* / META_* / TIKTOK_*)');
    }
  }
  if (env.automation.alimtalkEnabled && env.automation.alimtalkProvider === 'coolsms') {
    if (!env.integrations.alimtalk.apiKey) problems.push('ALIMTALK_PROVIDER=coolsms 인데 ALIMTALK_API_KEY(또는 MT_API_KEY) 가 비어 있습니다.');
    if (!env.integrations.alimtalk.apiSecret) problems.push('ALIMTALK_PROVIDER=coolsms 인데 ALIMTALK_API_SECRET(또는 MT_API_SECRET) 가 비어 있습니다.');
  }
  if (env.automation.alimtalkEnabled && env.automation.alimtalkProvider === 'emma') {
    problems.push('ALIMTALK_PROVIDER=emma 는 아직 구현되지 않았습니다(EMMA 알림톡 테이블 규격 미수령). coolsms 를 쓰거나 알림톡을 끄십시오.');
  }
  const m = env.integrations.mail;
  if (m.provider === 'ses') {
    if (!m.from) problems.push('MAIL_PROVIDER=ses 인데 MAIL_FROM 이 비어 있습니다.');
    if (!m.sesAccessKeyId || !m.sesSecretAccessKey) problems.push('MAIL_PROVIDER=ses 인데 SES 자격 증명(SES_ACCESS_KEY_ID/SES_SECRET_ACCESS_KEY 또는 AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)이 없습니다.');
  } else if (m.provider !== 'mock') {
    problems.push(`MAIL_PROVIDER=${m.provider} 는 지원하지 않습니다. (mock | ses)`);
  }
  return problems;
}

/**
 * 공급자 값 목록 (2026-12-17 점검 F-3). **구현된** 값만 적는다.
 *
 * 예전에는 오타·미구현 공급자(PAYOUT_PROVIDER=kftc, ESIGN_PROVIDER=modusign, MO_PROVIDER=xyz 등)가 부팅 점검을
 * 그대로 통과했다. 그 값은 호출 시점에야 "구현되지 않았습니다" 예외가 되거나(결제·문자 수신·지급) 조용히 실패해
 * 운영이 시작된 뒤에야 드러난다. 관리자 "외부 연동 준비 현황"(integration-readiness.ts)도 이 표를 쓴다.
 */
export const PROVIDER_VALUES = {
  PAYMENT_PROVIDER: ['mock', 'hecto'],
  MO_PROVIDER: ['mock', 'mtonet'],
  MT_PROVIDER: ['mock', 'coolsms', 'emma'],
  PAYOUT_PROVIDER: ['mock', 'manual'],
  ALIMTALK_PROVIDER: ['mock', 'coolsms'],
  SOCIAL_PROVIDER: ['mock', 'live'],
  ESIGN_PROVIDER: ['mock', 'internal'],
  CONTENT_PROVIDER: ['mock', 'llm', 'anthropic', 'openai'],
  LLM_PROVIDER: ['mock', 'anthropic', 'openai'],
  OCR_PROVIDER: ['mock', 'anthropic'],
  MAIL_PROVIDER: ['mock', 'ses'],
  CRYPTO_PROVIDER: ['local', 'aws-kms'],
  STORAGE_DRIVER: ['local', 's3'],
  CRON_RUNNER: ['internal', 'external', 'off'],
} as const satisfies Record<string, readonly string[]>;

export type ProviderEnvKey = keyof typeof PROVIDER_VALUES;

/** 계약·규격 수령 후 구현할 값(알려진 공급자). 오타와 구분해 안내 문구를 다르게 한다. */
export const PLANNED_PROVIDER_VALUES: Partial<Record<ProviderEnvKey, readonly string[]>> = {
  ALIMTALK_PROVIDER: ['emma'],
  ESIGN_PROVIDER: ['paysign', 'modusign'],
  PAYOUT_PROVIDER: ['hecto', 'kftc', 'settlebank'],
};

/** 코드가 소문자로 바꿔 읽는 값. 나머지는 적힌 그대로 비교한다(대문자 'HECTO' 는 어댑터가 모른다). */
const CASE_INSENSITIVE_PROVIDER_KEYS: ReadonlySet<ProviderEnvKey> = new Set([
  'CONTENT_PROVIDER', 'LLM_PROVIDER', 'OCR_PROVIDER', 'STORAGE_DRIVER', 'CRON_RUNNER',
]);

/** 환경변수에 적힌 공급자 값(비면 기본값). */
export function providerValue(key: ProviderEnvKey): string {
  const fallback = PROVIDER_VALUES[key][0];
  const v = str(key, fallback).trim();
  return CASE_INSENSITIVE_PROVIDER_KEYS.has(key) ? v.toLowerCase() : v;
}

export function providerValueProblems(): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(PROVIDER_VALUES) as ProviderEnvKey[]) {
    const v = providerValue(key);
    const allowed = PROVIDER_VALUES[key] as readonly string[];
    if (allowed.includes(v)) continue;
    if (PLANNED_PROVIDER_VALUES[key]?.includes(v)) {
      problems.push(`${key}=${v} 는 아직 구현되지 않았습니다(계약·규격 수령 후 구현). 지금 쓸 수 있는 값: ${allowed.join(' | ')}`);
    } else {
      problems.push(`${key}=${v} 는 알 수 없는 값입니다. 쓸 수 있는 값: ${allowed.join(' | ')}`);
    }
  }
  return problems;
}

/**
 * 기동을 막지는 않지만 운영자가 확인해야 하는 설정.
 *
 * "없으면 서비스가 위험한 값"은 assertProductionSafety() 에서 기동을 중단시키고,
 * "없으면 특정 기능만 멈추는 값"은 여기서 경고만 남긴다.
 */
export function bootWarnings(): string[] {
  const warnings: string[] = [];
  if (isProd && !env.cron.secret) {
    warnings.push(
      'CRON_SECRET 이 비어 있습니다. 정리 배치(/api/cron/cleanup)가 전건 401 로 거절되어 ' +
        '만료된 PIN 인증/확인 링크가 자동 취소되지 않습니다.',
    );
  }
  // provider=local 인데 마스터키가 없으면 개인정보 암호화가 호출 시점에 예외가 된다.
  if (env.crypto.provider === 'local' && !env.crypto.masterKey) {
    warnings.push('CRYPTO_MASTER_KEY 가 비어 있습니다. 개인정보 암호화가 호출 시점에 실패합니다.');
  }

  // ── local 이 아닌 환경(staging 포함)에서 mock 사업자가 남아 있는지 ─────────────────
  //
  // 운영(prod)은 assertProductionSafety() 가 기동을 중단시킨다. 스테이징은 검수를 위해
  // mock 을 켜 두는 경우가 있으므로 막지 않되, "실제 문자가 나가지 않는 상태"임을
  // 부팅 로그에 반드시 남긴다. 이 경고가 없으면 스테이징에서 문자를 못 받은 원인을
  // 코드에서 찾다가 시간을 버린다.
  if (!isLocal) {
    if (env.mo.provider === 'mock' && !env.emma.enabled) {
      warnings.push(
        `MO_PROVIDER=mock 입니다 (APP_ENV=${env.appEnv}). 실제 수신 문자를 받을 수 없고 시뮬레이터 경로만 동작합니다.`,
      );
    }
    if (env.mt.provider === 'mock') {
      warnings.push(
        `MT_PROVIDER=mock 입니다 (APP_ENV=${env.appEnv}). 실제 문자가 발송되지 않고 개발 아웃박스에만 쌓입니다.`,
      );
    }
    if (env.safety.safeMode) {
      warnings.push(
        `SAFE_MODE=true 입니다 (APP_ENV=${env.appEnv}). 결제·문자 어댑터가 mock 으로 대체됩니다.`,
      );
    }
    if (env.payment.provider === 'hecto' && isMockPinLink()) {
      warnings.push(
        'PAYMENT_PROVIDER=hecto 이지만 PIN 인증창은 아직 mock 구현입니다. ' +
          '(hecto.ts requestPinLink — 연동규격서 수령 후 교체 필요)',
      );
    }
    if (env.payment.pinCallbackIps.length === 0) {
      warnings.push('PIN_CALLBACK_IPS 가 비어 있습니다. PIN 완료 콜백의 발신 IP 검사가 생략됩니다.');
    }
    if (env.integrations.mail.provider === 'mock') {
      warnings.push(`MAIL_PROVIDER=mock 입니다 (APP_ENV=${env.appEnv}). 비밀번호 재설정·이메일 인증 메일이 발송되지 않습니다.`);
    }
  }
  // 2026-12-17 점검 F-7: 예시 설정의 "${APP_BASE_URL}/..." 를 그대로 옮기면 비밀 저장소·dotenv 는 변수를 펼치지 않아
  // 글자 그대로 남는다(결제창 복귀·소셜 로그인 주소가 깨진다). 펼쳐지지 않은 주소를 알린다.
  for (const k of ['APP_BASE_URL', 'HECTO_CALLBACK_URL', 'KAKAO_REDIRECT_URI', 'NAVER_REDIRECT_URI', 'S3_PUBLIC_BASE', 'CRON_RUNNER_BASE_URL']) {
    if ((process.env[k] ?? '').includes('${')) warnings.push(`${k} 에 펼쳐지지 않은 변수(\${...})가 있습니다. 절대 주소로 적어 주세요.`);
  }
  // 2026-12-17 점검 F-3: 운영은 부팅을 막고(assertProductionSafety), 그 밖의 환경은 경고로 남긴다.
  if (!isProd) for (const p of providerValueProblems()) warnings.push(p);
  // 실연동 LLM·글자 읽기를 골랐는데 키가 없으면 호출하지 않는다(화면에 "설정 없음"). 부팅 로그에도 남긴다.
  const llm = llmConfig();
  if (llm.provider === 'anthropic' && !llm.anthropicKey) warnings.push('LLM_PROVIDER=anthropic 인데 ANTHROPIC_API_KEY 가 비어 있습니다. AI 초안·대본이 동작하지 않습니다.');
  if (llm.provider === 'openai' && (!llm.openaiKey || !llm.model)) warnings.push('LLM_PROVIDER=openai 인데 OPENAI_API_KEY 또는 LLM_MODEL 이 비어 있습니다. AI 초안·대본이 동작하지 않습니다.');
  if (providerValue('OCR_PROVIDER') === 'anthropic' && !llm.anthropicKey) warnings.push('OCR_PROVIDER=anthropic 인데 ANTHROPIC_API_KEY 가 비어 있습니다. 서식·등록증 자동 인식이 동작하지 않습니다.');
  const kakao = env.social.kakao;
  const naver = env.social.naver;
  if (kakao.clientId && !kakao.redirectUri) warnings.push('KAKAO_CLIENT_ID 가 있는데 KAKAO_REDIRECT_URI 가 비어 있습니다. 카카오 로그인이 "준비 중" 으로 보입니다.');
  if (naver.clientId && (!naver.clientSecret || !naver.redirectUri)) warnings.push('NAVER_CLIENT_ID 가 있는데 NAVER_CLIENT_SECRET 또는 NAVER_REDIRECT_URI 가 비어 있습니다. 네이버 로그인이 "준비 중" 으로 보입니다.');
  return warnings;
}

/**
 * 부팅 시 1회 호출한다 (src/instrumentation.ts).
 * 운영 환경에서 위 점검을 통과하지 못하면 기동 자체를 중단시킨다.
 * — 잘못된 설정으로 조용히 서비스가 뜨는 것이 가장 위험하다.
 */
export function assertBootSafety(): void {
  const problems = assertProductionSafety();
  if (problems.length === 0) return;
  const msg = `[env] 운영 환경 설정 점검 실패\n- ${problems.join('\n- ')}`;
  throw new Error(msg);
}
