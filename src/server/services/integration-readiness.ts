import {
  contractIntegrations,
  contentProviderConfig,
  env,
  isProd,
  llmConfig,
  providerValue,
  providerValueProblems,
  PROVIDER_VALUES,
  type ProviderEnvKey,
} from '@/lib/env';
import { hectoPaymentAdapter, HECTO_REGISTRATION_RETURN_PATH } from '@/server/adapters/payment/hecto';
import { payoutMode } from '@/server/adapters/payout';
import { getAlimtalkAdapter } from '@/server/adapters/alimtalk';
import { getESignAdapter } from '@/server/adapters/esign';
import { getLlmAdapter } from '@/server/adapters/llm';
import { getOcrAdapter } from '@/server/adapters/ocr';
import { getMailAdapter } from '@/server/adapters/mail';
import { getIdentityAdapter } from '@/server/adapters/identity';
import { getTimestampAdapter } from '@/server/adapters/timestamp';
import { getBankFeedAdapter } from '@/server/adapters/bank-feed';
import { getCardAdapter } from '@/server/adapters/payment/card';
import { socialProviderStatus } from '@/server/adapters/social';
import { platformMissingCredentials, SNS_OAUTH_FAMILY, SNS_PLATFORMS, SNS_PLATFORM_LABEL, socialRedirectUri } from '@/server/adapters/sns/platforms';
import { cronRunnerMode } from '@/server/cron-runner';
import { storageConfig } from '@/server/uploads';
import { CARD_RETURN_PATH } from './card-payment';
import { IDENTITY_RETURN_PATH } from './identity';

/**
 * 외부 연동 준비 현황 (2026-12-17 점검 F-9).
 *
 * 계약·심사가 끝나는 순서대로 연동을 켤 때, 운영자가 "무엇을 넣어야 하고 공급자에 어떤 주소를 등록해야 하는지" 를
 * 한 화면에서 보게 한다. 값은 모두 서버 설정과 어댑터 info() 에서 읽는다 — DB·외부 호출 없음, 비밀값은 싣지 않는다.
 *
 * 상태
 *  - live          : 실연동이고 필요한 키가 있다
 *  - missing       : 실연동을 골랐는데 키·설정이 비었다(호출하지 않는다)
 *  - mock          : 모의 공급자(실제 호출 없음)
 *  - off           : 스위치가 꺼져 있다
 *  - manual        : 자동 연동 없이 사람이 처리한다(지급 파일 등)
 *  - unimplemented : 계약·규격 수령 후 구현할 자리(지정하면 운영 부팅 거부)
 */
export type ReadinessState = 'live' | 'missing' | 'mock' | 'off' | 'manual' | 'unimplemented';

export interface ReadinessRow {
  group: string;
  name: string;
  /** 공급자 값을 정하는 환경변수와 지금 값 */
  setting: string;
  state: ReadinessState;
  /** 비어 있는 설정·남은 일 */
  todo: string[];
  /** 공급자 콘솔에 등록할 우리 주소 */
  callbacks: string[];
}

const base = () => env.baseUrl.replace(/\/+$/, '');
const url = (path: string) => `${base()}${path}`;

function safeInfo(get: () => { mode: string; missingCredentials: string[] }): { mode: string; missing: string[]; error: string | null } {
  try {
    const i = get();
    return { mode: i.mode, missing: i.missingCredentials, error: null };
  } catch (e) {
    return { mode: 'live', missing: [], error: (e as Error).message };
  }
}

function setting(key: ProviderEnvKey): string {
  return `${key}=${providerValue(key)}`;
}

function liveOrMissing(missing: string[]): ReadinessState {
  return missing.length > 0 ? 'missing' : 'live';
}

export function integrationReadiness(): ReadinessRow[] {
  const rows: ReadinessRow[] = [];
  const c = contractIntegrations();

  // ── 결제·정산 ────────────────────────────────────────────────────────
  {
    const v = providerValue('PAYMENT_PROVIDER');
    const todo: string[] = [];
    let state: ReadinessState = 'mock';
    if (v === 'hecto') {
      const missing = hectoPaymentAdapter.info().missingCredentials;
      todo.push(...missing);
      todo.push('PIN 인증창 발급(requestPinLink) — 연동규격서 수령 후 구현(지금은 모의 화면)');
      if (!env.payment.pinCallbackSecret) todo.push('PAYMENT_PIN_CALLBACK_SECRET');
      if (env.payment.pinCallbackIps.length === 0) todo.push('PIN_CALLBACK_IPS');
      if (!process.env.PAYMENT_PIN_SUCCESS_CODES?.trim()) todo.push('PAYMENT_PIN_SUCCESS_CODES(규격의 성공 코드)');
      state = missing.length > 0 ? 'missing' : 'unimplemented';
    } else if (v !== 'mock') {
      state = 'unimplemented';
    }
    rows.push({
      group: '결제·정산',
      name: '계좌 후원(내통장결제)',
      setting: setting('PAYMENT_PROVIDER'),
      state,
      todo,
      callbacks: [url(HECTO_REGISTRATION_RETURN_PATH), url('/api/webhooks/pin-callback')],
    });
  }
  {
    const info = safeInfo(() => getCardAdapter().info());
    const state: ReadinessState = !c.cardEnabled ? 'off' : c.cardProvider === 'mock' ? 'mock' : info.error ? 'unimplemented' : liveOrMissing(info.missing);
    rows.push({
      group: '결제·정산',
      name: '카드 일시후원',
      setting: `CARD_PAYMENT_ENABLED=${c.cardEnabled} · CARD_PROVIDER=${c.cardProvider}`,
      state,
      todo: [...(info.error ? ['카드 PG 규격 수령 후 어댑터 구현(createCheckout·parseReturn·approve·inquire·cancel)'] : info.missing), '최고관리자 카드 수수료 정책 등록'],
      callbacks: [url(CARD_RETURN_PATH)],
    });
  }
  {
    const m = payoutMode();
    rows.push({
      group: '결제·정산',
      name: '정산금 지급(지급대행)',
      setting: setting('PAYOUT_PROVIDER'),
      state: m === 'mock' ? 'mock' : m === 'manual' ? 'manual' : 'unimplemented',
      todo: m === 'manual' ? ['지급 파일로 이체 후 지급 완료 기록'] : m === 'unimplemented' ? ['지급대행 규격 수령 후 어댑터 구현(transfer·inquire, requestId 멱등)'] : ['계약 전이면 운영은 PAYOUT_PROVIDER=manual'],
      callbacks: [],
    });
  }

  // ── 문자 ─────────────────────────────────────────────────────────────
  {
    const emma = env.emma.enabled;
    const v = providerValue('MO_PROVIDER');
    const todo: string[] = [];
    if (!emma) {
      if (!env.mo.webhookSecret) todo.push('MO_WEBHOOK_SECRET');
      if (env.mo.allowedIps.length === 0) todo.push('MO_ALLOWED_IPS');
    } else if (!env.cron.secret) todo.push('CRON_SECRET(EMMA 폴링)');
    rows.push({
      group: '문자',
      name: 'MO 수신(후원 문자)',
      setting: emma ? 'EMMA_ENABLED=true(DB 폴링)' : setting('MO_PROVIDER'),
      state: emma ? liveOrMissing(todo) : v === 'mock' ? 'mock' : (PROVIDER_VALUES.MO_PROVIDER as readonly string[]).includes(v) ? liveOrMissing(todo) : 'unimplemented',
      todo,
      callbacks: emma ? [] : [url('/api/webhooks/mo')],
    });
  }
  {
    const v = providerValue('MT_PROVIDER');
    const todo: string[] = [];
    if (v === 'coolsms') {
      if (!env.mt.apiKey) todo.push('MT_API_KEY');
      if (!env.mt.apiSecret) todo.push('MT_API_SECRET');
    }
    if (v === 'emma' && !env.emma.enabled) todo.push('EMMA_ENABLED');
    if (!process.env.MT_FROM_NUMBER?.trim() || env.mt.fromNumber === '15880000') todo.push('MT_FROM_NUMBER(사업자 등록 발신번호)');
    rows.push({
      group: '문자',
      name: '문자 발송(MT)',
      setting: setting('MT_PROVIDER'),
      state: v === 'mock' ? 'mock' : (PROVIDER_VALUES.MT_PROVIDER as readonly string[]).includes(v) ? liveOrMissing(todo) : 'unimplemented',
      todo,
      callbacks: [],
    });
  }
  {
    const info = safeInfo(() => getAlimtalkAdapter().info());
    const v = providerValue('ALIMTALK_PROVIDER');
    rows.push({
      group: '문자',
      name: '카카오 알림톡',
      setting: `ALIMTALK_ENABLED=${env.automation.alimtalkEnabled} · ${setting('ALIMTALK_PROVIDER')}`,
      state: !env.automation.alimtalkEnabled ? 'off' : v === 'mock' ? 'mock' : v === 'coolsms' ? liveOrMissing(info.missing) : 'unimplemented',
      todo: [...info.missing, '기관별 카카오 채널·정보성 템플릿 승인 코드(관리자 확인)'],
      callbacks: [],
    });
  }

  // ── 자동화 ───────────────────────────────────────────────────────────
  {
    const v = providerValue('SOCIAL_PROVIDER');
    for (const p of SNS_PLATFORMS) {
      const fam = SNS_OAUTH_FAMILY[p];
      const missing = platformMissingCredentials(p);
      rows.push({
        group: 'SNS 게시',
        name: SNS_PLATFORM_LABEL[p],
        setting: `SOCIAL_PUBLISH_ENABLED=${env.automation.socialPublishEnabled} · ${setting('SOCIAL_PROVIDER')}`,
        state: !fam ? 'manual' : !env.automation.socialPublishEnabled ? 'off' : v === 'mock' ? 'mock' : liveOrMissing(missing),
        todo: !fam ? ['공개 게시 API 없음 — 내려받아 직접 게시'] : missing,
        callbacks: fam ? [socialRedirectUri(p)] : [],
      });
    }
  }
  {
    const info = safeInfo(() => getESignAdapter().info());
    const v = providerValue('ESIGN_PROVIDER');
    rows.push({
      group: '자동화',
      name: '전자서명',
      setting: `ESIGN_ENABLED=${env.automation.esignEnabled} · ${setting('ESIGN_PROVIDER')}`,
      state: !env.automation.esignEnabled ? 'off' : v === 'mock' ? 'mock' : v === 'internal' ? 'live' : 'unimplemented',
      todo: v === 'internal' || v === 'mock' ? [] : info.missing,
      callbacks: [],
    });
  }
  {
    const cp = contentProviderConfig();
    const llm = getLlmAdapter().info();
    const llmMode = llmConfig().provider;
    rows.push({
      group: 'AI',
      name: 'LLM(AI 초안·콘텐츠 대본)',
      setting: `${setting('LLM_PROVIDER')} · ${setting('CONTENT_PROVIDER')}`,
      state: llmMode === 'mock' ? 'mock' : (PROVIDER_VALUES.LLM_PROVIDER as readonly string[]).includes(llmMode) ? liveOrMissing(llm.missingCredentials) : 'unimplemented',
      todo: [...llm.missingCredentials, ...(cp.mode === 'mock' ? ['콘텐츠 대본은 CONTENT_PROVIDER=llm 일 때 LLM 사용'] : [])],
      callbacks: [],
    });
    const ocr = safeInfo(() => getOcrAdapter().info());
    const ov = providerValue('OCR_PROVIDER');
    rows.push({
      group: 'AI',
      name: '서식·등록증 글자 읽기(OCR)',
      setting: setting('OCR_PROVIDER'),
      state: ov === 'mock' ? 'mock' : ocr.error ? 'unimplemented' : liveOrMissing(ocr.missing),
      todo: ocr.missing,
      callbacks: [],
    });
  }

  // ── 계약 연동 ───────────────────────────────────────────────────────
  {
    const info = safeInfo(() => getIdentityAdapter().info());
    const required = Object.entries(c.identityRequired).filter(([, on]) => on).map(([k]) => k);
    rows.push({
      group: '계약 연동',
      name: '본인인증',
      setting: `IDENTITY_PROVIDER=${c.identityProvider}${required.length ? ` · 필수: ${required.join(', ')}` : ''}`,
      state: c.identityProvider === 'mock' ? (required.length ? 'mock' : 'off') : info.error ? 'unimplemented' : liveOrMissing(info.missing),
      todo: info.error ? ['PASS·NICE 규격 수령 후 어댑터 구현(start·fetchResult)'] : info.missing,
      callbacks: [url(IDENTITY_RETURN_PATH)],
    });
    const ts = safeInfo(() => getTimestampAdapter().info());
    rows.push({
      group: '계약 연동',
      name: '전자서명 시점확인',
      setting: `TIMESTAMP_PROVIDER=${c.timestampProvider}`,
      state: c.timestampProvider === 'mock' ? 'mock' : ts.error ? 'unimplemented' : liveOrMissing(ts.missing),
      todo: ts.error ? ['TSA 계약·규격 수령 후 구현'] : ts.missing,
      callbacks: [],
    });
    const bf = safeInfo(() => getBankFeedAdapter().info());
    rows.push({
      group: '계약 연동',
      name: '기관 통장 거래내역 자동 조회',
      setting: `BANK_FEED_ENABLED=${c.bankFeedEnabled} · BANK_FEED_PROVIDER=${c.bankFeedProvider}`,
      state: !c.bankFeedEnabled ? 'off' : c.bankFeedProvider === 'mock' ? 'mock' : bf.error ? 'unimplemented' : liveOrMissing(bf.missing),
      todo: bf.error ? ['오픈뱅킹·펌뱅킹 계약 후 구현'] : bf.missing,
      callbacks: [],
    });
  }

  // ── 계정·메일 ───────────────────────────────────────────────────────
  for (const p of ['kakao', 'naver'] as const) {
    const s = socialProviderStatus(p);
    const cfg = p === 'kakao' ? env.social.kakao : env.social.naver;
    rows.push({
      group: '계정·메일',
      name: `${s.label} 로그인(기관 후원 회원)`,
      setting: `${p.toUpperCase()}_CLIENT_ID ${cfg.clientId ? '있음' : '없음'}`,
      state: s.ready ? 'live' : cfg.clientId ? 'missing' : 'off',
      todo: s.missing,
      callbacks: [cfg.redirectUri || url(`/api/auth/social/${p}/callback`)],
    });
  }
  {
    const info = getMailAdapter().info();
    const v = providerValue('MAIL_PROVIDER');
    rows.push({
      group: '계정·메일',
      name: '메일(비밀번호 재설정·이메일 인증)',
      setting: setting('MAIL_PROVIDER'),
      state: v === 'mock' ? 'mock' : v === 'ses' ? liveOrMissing(info.missingCredentials) : 'unimplemented',
      todo: info.missingCredentials,
      callbacks: [],
    });
  }

  // ── 기반 ─────────────────────────────────────────────────────────────
  {
    const st = storageConfig();
    rows.push({
      group: '기반',
      name: '파일 저장소',
      setting: setting('STORAGE_DRIVER'),
      state: st.driver === 's3' ? liveOrMissing(st.bucket ? [] : ['S3_BUCKET']) : 'mock',
      todo: st.driver === 's3' ? (st.bucket ? [] : ['S3_BUCKET']) : ['운영은 STORAGE_DRIVER=s3'],
      callbacks: [],
    });
    const kms = env.crypto.provider === 'aws-kms';
    const kmsTodo = kms
      ? [
          ...(env.crypto.kmsKeyId ? [] : ['AWS_KMS_KEY_ID']),
          ...(process.env.CRYPTO_KMS_DATA_KEYS?.trim() ? [] : ['CRYPTO_KMS_DATA_KEYS(npx tsx tools/kms-data-key.ts)']),
          ...(process.env.CRYPTO_KMS_ACTIVE_KEY_ID?.trim() ? [] : ['CRYPTO_KMS_ACTIVE_KEY_ID']),
        ]
      : ['운영은 CRYPTO_PROVIDER=aws-kms'];
    rows.push({
      group: '기반',
      name: '개인정보 암호화',
      setting: setting('CRYPTO_PROVIDER'),
      state: kms ? liveOrMissing(kmsTodo) : 'mock',
      todo: kmsTodo,
      callbacks: [],
    });
    const mode = cronRunnerMode();
    rows.push({
      group: '기반',
      name: '배치 실행',
      setting: setting('CRON_RUNNER'),
      state: mode === 'off' ? 'off' : liveOrMissing(env.cron.secret ? [] : ['CRON_SECRET']),
      todo: [...(env.cron.secret ? [] : ['CRON_SECRET']), ...(mode === 'external' ? ['외부 스케줄러 등록(npx tsx tools/cron-schedule.ts)'] : [])],
      callbacks: [],
    });
  }
  return rows;
}

/** 운영 부팅을 막을 공급자 값 문제(오타·미구현). 운영이 아니면 경고로만 쓰인다. */
export function readinessProblems(): { blocking: boolean; problems: string[] } {
  return { blocking: isProd, problems: providerValueProblems() };
}

export const READINESS_STATE_LABEL: Record<ReadinessState, string> = {
  live: '연동됨',
  missing: '설정 필요',
  mock: '모의',
  off: '꺼짐',
  manual: '수동 처리',
  unimplemented: '구현 대기',
};
