import { prisma } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import { newId } from '@/lib/id';
import { generateToken } from '@/lib/crypto';
import { logger } from '@/lib/logger';
import { registerConsumer, type StoredDomainEvent } from '../events';
import { registerApprovalHandler, requestApproval, cancelApproval, ApprovalError, type ApprovalRow } from '../approvals';
import { JOURNEYS, journeyDef, defaultParams } from './definitions';
import { PAID_STATUSES } from '@/components/studio/shared';
import { JourneyBlockedError, type JourneyContext, type JourneyDef, type ParamValue, type StepDef, type StepEnv, type StepOutcome } from './types';
import { RELATIONAL_WEEKLY_CAP, kindOfJourneyStep } from '../outbound/classify';
import { relationalCapCount } from '../outbound/coordinator';
import { autoPauseReason } from '../outbound/pause';

/**
 * 저니 엔진.
 *
 *  - 이벤트 소비자('journeys')가 켜진 저니마다 실행(journey_run)을 만든다. (저니, 이벤트) 유일.
 *  - 실행은 단계를 순서대로 돈다. 대기(wait)·보류(retry)·승인 대기에서 멈추고, /api/cron/events 가
 *    기한이 된 실행을 다시 집는다. 선점은 조건부 갱신(locked_at)이라 겹친 배치가 같은 실행을 함께 돌지 않는다.
 *  - 발송 단계 공통 보호:
 *      탈퇴·기관 차단 → 끝냄 / 후원자가 그 기관 안내 수신을 껐으면 → 끝냄
 *      야간(21시~8시 KST) → 다음 날 9시로 보류 / 후원자당 7일 발송 상한 → 하루 보류(최대 14번 보류 후 건너뜀)
 *      기관이 '승인 후 보내기' 로 둔 단계 → 승인 요청(approval_request)을 쌓고 승인 대기
 *  - 단계 예외는 실행만 재시도(최대 5회) — 업무(결제·약정) 결과는 바뀌지 않는다.
 */

export const JOURNEY_MAX_ATTEMPTS = 5;
export const JOURNEY_LEASE_MS = 5 * 60_000;
/** 7일 상한 — 통합 발송 관리의 관계·정보형 상한과 같은 상수(코드 한 곳, 2026-11-09 D2) */
export const JOURNEY_WEEKLY_SEND_CAP = RELATIONAL_WEEKLY_CAP;
export const JOURNEY_MAX_DEFERRALS = 14;
/** 저니 단계 승인 기한(일). 지나면 그 실행은 멈춘다(2026-11-13 점검 A-L3). */
export const JOURNEY_APPROVAL_TTL_DAYS = 14;
/** 보내는 도중 예외로 끝나 실제 발송 여부를 모르는 문자 단계(2026-11-13 점검 A-M7) */
export const JOURNEY_UNKNOWN_DETAIL = '이전 발송 시도의 결과를 확인하지 못해 다시 보내지 않았습니다(결과 미확인 — 필요하면 직접 연락해 주세요)';
const QUIET_START = 21; // 21시부터
const QUIET_END = 9; // 9시 전까지
/** JOURNEY_QUIET_HOURS=off 이면 야간 보류를 끈다(테스트·특수 운영용). 기본은 켜짐. */
const quietEnabled = () => (process.env.JOURNEY_QUIET_HOURS ?? 'on') !== 'off';

// ---------------------------------------------------------------------------
// 설정
// ---------------------------------------------------------------------------

export interface ResolvedJourneySetting {
  def: JourneyDef;
  enabled: boolean;
  approvals: Record<string, boolean>;
  params: Record<string, ParamValue>;
  saved: boolean;
}

function resolve(def: JourneyDef, row?: { enabled: boolean; approvals: unknown; params: unknown } | null): ResolvedJourneySetting {
  const approvals: Record<string, boolean> = {};
  for (const s of def.steps) if (s.approvable) approvals[s.key] = Boolean(s.defaultApproval);
  const savedApprovals = (row?.approvals ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(approvals)) if (typeof savedApprovals[k] === 'boolean') approvals[k] = savedApprovals[k] as boolean;
  const params = defaultParams(def);
  const savedParams = (row?.params ?? {}) as Record<string, unknown>;
  for (const p of def.params) {
    const v = savedParams[p.key];
    if (p.type === 'number' && typeof v === 'number' && Number.isFinite(v)) params[p.key] = v;
    if (p.type === 'boolean' && typeof v === 'boolean') params[p.key] = v;
    if (p.type === 'numberList' && Array.isArray(v) && v.every((x) => typeof x === 'number')) params[p.key] = v as number[];
  }
  return { def, enabled: row ? row.enabled : def.defaultEnabled, approvals, params, saved: Boolean(row) };
}

export async function journeySettings(merchantId: string): Promise<ResolvedJourneySetting[]> {
  const rows = await prisma.journeySetting.findMany({ where: { merchantId } });
  const byKey = new Map(rows.map((r) => [r.journeyKey, r]));
  return JOURNEYS.map((d) => resolve(d, byKey.get(d.key)));
}

export async function journeySetting(merchantId: string, key: string): Promise<ResolvedJourneySetting | null> {
  const def = journeyDef(key);
  if (!def) return null;
  const row = await prisma.journeySetting.findUnique({ where: { merchantId_journeyKey: { merchantId, journeyKey: key } } });
  return resolve(def, row);
}

export class JourneyError extends Error {}

/** 설정 저장. 정의에 있는 단계·값만 받고 범위를 검사한다. */
export async function saveJourneySetting(
  merchantId: string,
  key: string,
  input: { enabled: boolean; approvals: Record<string, boolean>; params: Record<string, unknown> },
  userId: string,
) {
  const def = journeyDef(key);
  if (!def) throw new JourneyError('알 수 없는 자동 안내입니다.');
  const approvals: Record<string, boolean> = {};
  for (const s of def.steps) if (s.approvable) approvals[s.key] = Boolean(input.approvals[s.key]);
  const params: Record<string, ParamValue> = {};
  const current = (await journeySetting(merchantId, key))!.params;
  for (const p of def.params) {
    const raw = input.params[p.key];
    // 값을 보내지 않은 항목은 지금 값(없으면 기본값)을 그대로 둔다.
    if (raw === undefined || (p.type !== 'boolean' && raw === '')) {
      params[p.key] = current[p.key] ?? p.default;
      continue;
    }
    if (p.type === 'boolean') params[p.key] = Boolean(raw);
    else if (p.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new JourneyError(`${p.label} 값을 확인해 주세요.`);
      if ((p.min !== undefined && n < p.min) || (p.max !== undefined && n > p.max)) throw new JourneyError(`${p.label}은(는) ${p.min ?? ''}~${p.max ?? ''} 사이로 입력해 주세요.`);
      params[p.key] = Math.round(n);
    } else {
      const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[,\s]+/))
        .map((x) => Number(x))
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 1000);
      if (list.length > 12) throw new JourneyError(`${p.label}은(는) 12개까지 입력할 수 있습니다.`);
      params[p.key] = [...new Set(list)].sort((a, b) => a - b);
    }
  }
  return prisma.journeySetting.upsert({
    where: { merchantId_journeyKey: { merchantId, journeyKey: key } },
    create: { id: newId(), merchantId, journeyKey: key, enabled: input.enabled, approvals, params: params as Prisma.InputJsonValue, updatedBy: userId },
    update: { enabled: input.enabled, approvals, params: params as Prisma.InputJsonValue, updatedBy: userId },
  });
}

// ---------------------------------------------------------------------------
// 실행 만들기 (이벤트 소비자)
// ---------------------------------------------------------------------------

export async function startJourneysForEvent(ev: StoredDomainEvent): Promise<string[]> {
  const defs = JOURNEYS.filter((d) => (d.triggers as readonly string[]).includes(ev.type));
  if (defs.length === 0) return [];
  const created: string[] = [];
  for (const def of defs) {
    const setting = await journeySetting(ev.merchantId, def.key);
    if (!setting?.enabled) continue;
    if (def.accept && !def.accept(ev, setting.params)) continue;
    const triggerKey = `${def.key}:${ev.id}`;
    const r = await prisma.journeyRun.createMany({
      data: [
        {
          id: newId(),
          merchantId: ev.merchantId,
          journeyKey: def.key,
          triggerKey,
          eventId: ev.id,
          payerId: ev.payerId,
          subjectType: ev.subjectType,
          subjectId: ev.subjectId,
          context: def.buildContext(ev) as Prisma.InputJsonValue,
          startedAt: ev.occurredAt,
        },
      ],
      skipDuplicates: true,
    });
    const row = await prisma.journeyRun.findUnique({ where: { triggerKey }, select: { id: true } });
    if (r.count > 0 && row) created.push(row.id);
  }
  return created;
}

// ---------------------------------------------------------------------------
// 실행 진행
// ---------------------------------------------------------------------------

function kstHour(d: Date) {
  return new Date(d.getTime() + 9 * 3_600_000).getUTCHours();
}

/** 다음 9시(KST) */
export function nextMorning(d: Date): Date {
  const k = new Date(d.getTime() + 9 * 3_600_000);
  const day = k.getUTCHours() >= QUIET_END ? 1 : 0;
  const target = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate() + day, QUIET_END, 0, 0) - 9 * 3_600_000;
  return new Date(target);
}

export function isQuietHour(d: Date, force = false) {
  if (!force && !quietEnabled()) return false;
  const h = kstHour(d);
  return h >= QUIET_START || h < QUIET_END;
}

type RunRow = Awaited<ReturnType<typeof prisma.journeyRun.findUniqueOrThrow>>;

/** 발송 단계 공통 보호. null 이면 보내도 된다. */
async function sendGuard(run: RunRow, now: Date, step?: StepDef): Promise<StepOutcome | null> {
  if (!run.payerId) return { type: 'stop', detail: '후원자 없음' };
  const [payer, link, blocked] = await Promise.all([
    prisma.payerProfile.findUnique({ where: { id: run.payerId }, select: { onboardingStatus: true } }),
    prisma.payerMerchantLink.findUnique({
      where: { payerId_merchantId: { payerId: run.payerId, merchantId: run.merchantId } },
      select: { payerBlockedAt: true, noticeOptOutAt: true },
    }),
    prisma.blockedPayer.findFirst({ where: { merchantId: run.merchantId, payerId: run.payerId }, select: { id: true } }),
  ]);
  if (!payer || payer.onboardingStatus === 'WITHDRAWN') return { type: 'stop', detail: '탈퇴한 후원자' };
  if (blocked || link?.payerBlockedAt) return { type: 'stop', detail: '차단 관계' };
  if (link?.noticeOptOutAt) return { type: 'stop', detail: '후원자가 이 기관 안내 수신을 끔' };
  // 결제에서 시작한 실행: 보내기 직전 결제가 아직 성공 상태인지 본다(승인 대기·야간 보류 중 환불 — 점검 A-M3).
  const ctx = (run.context ?? {}) as JourneyContext;
  if (ctx.chargeId) {
    const c = await prisma.charge.findUnique({ where: { id: ctx.chargeId }, select: { status: true } });
    if (!c || !(PAID_STATUSES as readonly string[]).includes(c.status)) return { type: 'stop', detail: '환불·취소된 후원' };
  }
  if (ctx.offlineDonationId) {
    const o = await prisma.offlineDonation.findUnique({ where: { id: ctx.offlineDonationId }, select: { status: true } });
    if (!o || o.status !== 'CONFIRMED') return { type: 'stop', detail: '확정 취소된 계좌이체' };
  }
  // 열린 문의·진행 중 환불 → 담당자 확인 전까지 관계·정보형 단계만 하루씩 보류(2026-11-09 D1-2). 일정·재개 안내 같은 거래형 단계는 멈추지 않는다.
  if (step && kindOfJourneyStep(step.key)) {
    const pause = await autoPauseReason(run.merchantId, run.payerId);
    if (pause) return { type: 'retry', until: new Date(now.getTime() + 86_400_000), detail: `${pause} — 담당자 확인 전 자동 안내 보류` };
  }
  if (isQuietHour(now)) return { type: 'retry', until: nextMorning(now), detail: '야간 발송 보류' };
  // 7일 상한은 저니 밖 관계·정보형 안내(월간 안내 등 발송 대기열)까지 합쳐 센다(2026-11-09 D2-3).
  // 때가 정해진 안내(봉사 전날·정기후원 재개 방법)는 상한에 걸려 하루 미뤄지면 의미가 없어 상한을 적용하지 않는다(2026-11-13 점검 A-L1).
  if (step?.timely) return null;
  const sent = await relationalCapCount(prisma, run.merchantId, run.payerId, now);
  if (sent >= JOURNEY_WEEKLY_SEND_CAP) return { type: 'retry', until: new Date(now.getTime() + 86_400_000), detail: `후원자당 7일 ${JOURNEY_WEEKLY_SEND_CAP}건 상한` };
  return null;
}

/** 발송 단계 중복 키. 같은 실행의 같은 단계는 한 번만 보낸다(겹친 실행·재시작 — 점검 A-3). */
export function journeySendKey(runId: string, stepKey: string) {
  return `journey:${runId}:${stepKey}`;
}

type Reservation = { type: 'reserved'; id: string } | { type: 'already' } | StepOutcome;

/**
 * 발송 예약. 후원자 단위 잠금 아래에서 7일 상한을 다시 세고, 통과하면 발송 중복 키로 SENDING 행(sent=true)을 만든다.
 *  - 같은 키가 이미 있으면 앞선 실행이 보냈거나 보내는 중이다 → 다시 보내지 않는다.
 *  - 예약 행이 상한 계산에 바로 들어가므로 동시에 도는 다른 실행이 상한을 넘기지 못한다(점검 A 낮음).
 *  - 상한 기준은 지금처럼 (기관, 후원자)다. 전체 기준으로 바꿀지는 운영 결정 사항이다(보고서 '코드 밖 확인').
 */
async function reserveSend(run: RunRow, step: StepDef, now: Date): Promise<Reservation> {
  const key = journeySendKey(run.id, step.key);
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`journey-send:${run.merchantId}:${run.payerId ?? '-'}`}))`;
      const existing = await tx.journeyStepLog.findUnique({ where: { dedupeKey: key }, select: { id: true } });
      if (existing) return { type: 'already' as const };
      const sent = step.timely ? 0 : await relationalCapCount(tx, run.merchantId, run.payerId, now);
      if (sent >= JOURNEY_WEEKLY_SEND_CAP) {
        return { type: 'retry' as const, until: new Date(now.getTime() + 86_400_000), detail: `후원자당 7일 ${JOURNEY_WEEKLY_SEND_CAP}건 상한` };
      }
      const row = await tx.journeyStepLog.create({
        data: {
          id: newId(), runId: run.id, stepIndex: run.stepIndex, stepKey: step.key, outcome: 'SENDING', sent: true, dedupeKey: key,
          merchantId: run.merchantId, payerId: run.payerId,
        },
        select: { id: true },
      });
      return { type: 'reserved' as const, id: row.id };
    });
  } catch (e) {
    if ((e as { code?: string })?.code === 'P2002') return { type: 'already' };
    throw e;
  }
}

async function log(run: RunRow, stepIndex: number, step: StepDef | null, outcome: string, detail?: string, sent = false) {
  await prisma.journeyStepLog.create({
    data: {
      id: newId(), runId: run.id, stepIndex, stepKey: step?.key ?? '-', outcome, sent, detail: detail?.slice(0, 300) ?? null,
      merchantId: run.merchantId, payerId: run.payerId,
    },
  });
}

/** 한 실행을 가능한 데까지 진행한다. 다른 실행이 잡고 있으면 아무것도 하지 않는다. */
export async function advanceRun(runId: string, now = new Date()): Promise<{ status: string } | null> {
  const owner = `${now.getTime()}:${generateToken(6)}`;
  // 선점 시각은 잡는 순간의 시각이다(호출한 배치의 시작 시각이 아니다 — 점검 A-3). now 는 단계 판단(야간·기한)에만 쓴다.
  const claimAt = new Date(Math.max(Date.now(), now.getTime()));
  const leaseCut = new Date(claimAt.getTime() - JOURNEY_LEASE_MS);
  const claim = await prisma.journeyRun.updateMany({
    where: {
      id: runId,
      dueAt: { lte: now },
      OR: [
        { status: 'WAITING', OR: [{ lockedAt: null }, { lockedAt: { lt: leaseCut } }] },
        { status: 'RUNNING', lockedAt: { lt: leaseCut } },
      ],
    },
    data: { status: 'RUNNING', lockedAt: claimAt, lockedBy: owner },
  });
  if (claim.count === 0) return null;

  let run = await prisma.journeyRun.findUniqueOrThrow({ where: { id: runId } });
  const def = journeyDef(run.journeyKey);
  const finish = async (status: string, data: Prisma.JourneyRunUpdateManyMutationInput = {}) => {
    await prisma.journeyRun.updateMany({ where: { id: runId, lockedBy: owner }, data: { status, lockedAt: null, lockedBy: null, ...data } });
    return { status };
  };
  if (!def) return finish('STOPPED', { lastError: '정의가 없는 저니', finishedAt: now });
  const setting = await journeySetting(run.merchantId, run.journeyKey);
  if (!setting?.enabled) {
    await log(run, run.stepIndex, null, 'STOPPED', '기관이 자동 안내를 껐음');
    return finish('STOPPED', { finishedAt: now });
  }
  const merchantRow = await prisma.merchantProfile.findUnique({ where: { id: run.merchantId }, select: { id: true, displayName: true, status: true } });
  if (!merchantRow) return finish('STOPPED', { finishedAt: now, lastError: '기관 없음' });
  // 정지·반려된 기관의 자동 안내는 멈춘다(2026-12-09 점검 M-4). 감사장·영수증 정보 안내가 정지 뒤에도 나가던 문제.
  // 멈춘 실행은 다시 승인돼도 이어 보내지 않는다(몇 주 지난 감사 안내가 뒤늦게 나가지 않게).
  if (merchantRow.status !== 'APPROVED') {
    await log(run, run.stepIndex, null, 'STOPPED', '기관이 승인 상태가 아님');
    return finish('STOPPED', { finishedAt: now, lastError: '기관이 승인 상태가 아님' });
  }
  const merchant = { id: merchantRow.id, displayName: merchantRow.displayName };

  for (let guard = 0; guard < 20; guard += 1) {
    const idx = run.stepIndex;
    const step = def.steps[idx];
    if (!step) return finish('DONE', { finishedAt: now });
    const ctx = (run.context ?? {}) as JourneyContext;
    const env: StepEnv = {
      run: { id: run.id, merchantId: run.merchantId, payerId: run.payerId, journeyKey: run.journeyKey, triggerKey: run.triggerKey, startedAt: run.startedAt, context: ctx, subjectType: run.subjectType },
      params: setting.params,
      merchant,
      now,
    };
    let outcome: StepOutcome;
    let reservedId: string | null = null;
    let unknownResult = false;
    try {
      // 1) 반려된 단계는 건너뛴다
      if (ctx.rejected?.[step.key]) outcome = { type: 'skip', detail: '담당자가 반려함' };
      else {
        // 2) 조건
        const ok = step.when ? await step.when(env) : true;
        if (ok !== true) outcome = { type: 'skip', detail: ok };
        else {
          // 3) 발송 보호
          const blocked = step.sends ? await sendGuard(run, now, step) : null;
          if (blocked) outcome = blocked;
          // 4) 승인
          else if (step.approvable && setting.approvals[step.key] && !ctx.approved?.[step.key]) {
            const title = (await step.approvalTitle?.(env)) ?? step.label;
            await requestApproval({
              merchantId: run.merchantId,
              kind: 'JOURNEY_STEP',
              title,
              summary: `${def.label} · ${step.label}`,
              payload: { runId: run.id, stepKey: step.key, stepIndex: idx, journeyKey: def.key },
              subjectType: run.subjectType ?? undefined,
              subjectId: run.subjectId ?? undefined,
              payerId: run.payerId,
              dedupeKey: `journey:${run.id}:${step.key}`,
              // 몇 달 뒤 승인해 그때 감사장이 나가지 않게 기한을 둔다(2026-11-13 점검 A-L3). 지나면 stopExpiredJourneyApprovals 가 실행을 멈춘다.
              expiresAt: new Date(now.getTime() + JOURNEY_APPROVAL_TTL_DAYS * 86_400_000),
            });
            await log(run, idx, step, 'AWAITING_APPROVAL', '승인 대기함에 올림');
            return finish('AWAITING_APPROVAL');
          } else if (step.sends) {
            // 발송 예약(중복 키 + 상한) 뒤에 보낸다.
            const r = await reserveSend(run, step, now);
            if (r.type === 'already') {
              // 문자 단계: 앞선 실행이 이미 보냈다(또는 보내다 멈췄다 — 두 번 보내는 것보다 안전하다).
              // 문서 단계: 발급 자체가 dedupeKey 로 한 번이라 다시 불러 결과만 맞춘다.
              const sendKey = journeySendKey(run.id, step.key);
              const prev = await prisma.journeyStepLog.findUnique({ where: { dedupeKey: sendKey }, select: { id: true, outcome: true } });
              if (step.kind === 'document') {
                outcome = await step.run(env);
                // 앞선 시도가 일시 오류로 끝났고 이번에 발급됐으면 예약 행을 완료로 맞춘다(2026-11-13 점검 A-M1).
                if (outcome.type === 'done' && (prev?.outcome === 'FAILED' || prev?.outcome === 'SENDING')) {
                  await prisma.journeyStepLog.update({ where: { id: prev.id }, data: { outcome: 'DONE', sent: true, detail: outcome.detail?.slice(0, 300) ?? null } }).catch(() => undefined);
                  reservedId = prev.id;
                } else if (outcome.type === 'done') outcome = { ...outcome, sent: false };
              } else if (prev?.outcome === 'FAILED') {
                // 보내는 도중 예외 — 실제로 나갔는지 알 수 없다. 다시 보내지 않고 "결과 미확인" 으로 남긴다(2026-11-13 점검 A-M7).
                outcome = { type: 'skip', detail: JOURNEY_UNKNOWN_DETAIL };
                unknownResult = true;
              } else if (prev?.outcome === 'SENDING') {
                // 보내는 도중 프로세스가 멈춰 예약 행이 SENDING 으로 남았다(실행 선점이 풀려 다시 잡힘) — 예외와 같이 결과 미확인.
                // 예약 행 자체를 UNKNOWN 으로 바꾸고 새 기록은 남기지 않는다(상한에는 그대로 센다 — 나갔을 수 있다). 2026-11-27 점검 L-3.
                await prisma.journeyStepLog.updateMany({ where: { id: prev.id, outcome: 'SENDING' }, data: { outcome: 'UNKNOWN', detail: JOURNEY_UNKNOWN_DETAIL } });
                outcome = { type: 'skip', detail: JOURNEY_UNKNOWN_DETAIL };
                reservedId = prev.id;
              } else outcome = { type: 'skip', detail: '이미 보낸 단계' };
            } else if (r.type !== 'reserved') outcome = r;
            else {
              reservedId = r.id;
              try {
                outcome = await step.run(env);
              } catch (e) {
                // 발송 전 점검에서 막힘 — 보내지 않았다. 예약을 지워 상한·중복 키에서 뺀다(고친 뒤 다시 실행하면 보낸다).
                if (e instanceof JourneyBlockedError) {
                  await prisma.journeyStepLog.delete({ where: { id: r.id } }).catch(() => undefined);
                  reservedId = null;
                  throw e;
                }
                // 보냈는지 모르는 예외 — 예약을 남겨 두어 다시 보내지 않는다(월간 안내와 같은 기준).
                // 문서 단계는 발급이 실패하면 아무것도 나가지 않으므로 상한에서 뺀다(다음 시도가 같은 발급 키로 다시 발급한다).
                await prisma.journeyStepLog
                  .update({ where: { id: r.id }, data: { outcome: 'FAILED', detail: (e as Error).message.slice(0, 300), ...(step.kind === 'document' ? { sent: false } : {}) } })
                  .catch(() => undefined);
                reservedId = null;
                throw e;
              }
              if (outcome.type === 'done' && outcome.sent !== false) {
                await prisma.journeyStepLog.update({ where: { id: r.id }, data: { outcome: 'DONE', detail: outcome.detail?.slice(0, 300) ?? null } });
              } else {
                // 보내지 않았다(실패·건너뜀·이미 보낸 문서) → 예약을 지워 상한·중복 키에서 뺀다.
                await prisma.journeyStepLog.delete({ where: { id: r.id } }).catch(() => undefined);
                reservedId = null;
              }
            }
          } else outcome = await step.run(env);
        }
      }
    } catch (e) {
      const message = (e as Error).message;
      // 고칠 일이 있어 막힘(발송 전 점검): 다시 시도해도 같다 — 재시도하지 않고 막힌 일(FAILED)로 둔다(2026-11-09 C2).
      if (e instanceof JourneyBlockedError) {
        await log(run, idx, step, 'BLOCKED', message);
        return finish('FAILED', { attempts: run.attempts, lastError: message.slice(0, 500), finishedAt: now });
      }
      const attempts = run.attempts + 1;
      logger.warn('저니 단계 실패', { runId, step: step.key, message });
      await log(run, idx, step, 'FAILED', message);
      if (attempts >= JOURNEY_MAX_ATTEMPTS) return finish('FAILED', { attempts, lastError: message.slice(0, 500), finishedAt: now });
      return finish('WAITING', { attempts, lastError: message.slice(0, 500), dueAt: new Date(now.getTime() + attempts * 10 * 60_000) });
    }

    switch (outcome.type) {
      case 'done':
      case 'skip': {
        // 예약 행이 이미 DONE·sent 로 남았으면 다시 쓰지 않는다(상한에 두 번 세지 않게).
        if (!reservedId) await log(run, idx, step, unknownResult ? 'UNKNOWN' : outcome.type === 'done' ? 'DONE' : 'SKIPPED', outcome.detail, outcome.type === 'done' && Boolean(outcome.sent));
        // 보류 횟수는 단계마다 센다 — 다음 단계로 넘어가면 0 부터(점검 A 낮음).
        run = await prisma.journeyRun.update({
          where: { id: runId },
          data: { stepIndex: idx + 1, attempts: 0, lastError: null, ...(ctx.deferrals ? { context: { ...ctx, deferrals: 0 } as Prisma.InputJsonValue } : {}) },
        });
        continue;
      }
      case 'stop': {
        await log(run, idx, step, 'STOPPED', outcome.detail);
        return finish('STOPPED', { finishedAt: now });
      }
      case 'wait': {
        await log(run, idx, step, 'WAIT', outcome.detail);
        const resetCtx = ctx.deferrals ? { context: { ...ctx, deferrals: 0 } as Prisma.InputJsonValue } : {};
        if (outcome.until <= now) {
          run = await prisma.journeyRun.update({ where: { id: runId }, data: { stepIndex: idx + 1, ...resetCtx } });
          continue;
        }
        return finish('WAITING', { stepIndex: idx + 1, dueAt: outcome.until, ...resetCtx });
      }
      case 'retry': {
        const deferrals = (ctx.deferrals ?? 0) + 1;
        await log(run, idx, step, 'BLOCKED', outcome.detail);
        if (deferrals > JOURNEY_MAX_DEFERRALS) {
          await log(run, idx, step, 'SKIPPED', '보류가 길어져 건너뜀');
          run = await prisma.journeyRun.update({ where: { id: runId }, data: { stepIndex: idx + 1, context: { ...ctx, deferrals: 0 } as Prisma.InputJsonValue } });
          continue;
        }
        return finish('WAITING', { dueAt: outcome.until, context: { ...ctx, deferrals } as Prisma.InputJsonValue });
      }
    }
  }
  return finish('WAITING', { dueAt: new Date(now.getTime() + 60_000) });
}

/** 기한이 된 실행을 진행한다(/api/cron/events). */
/** 한 번의 advanceDueJourneyRuns 가 실행을 잡는 시간 상한(선점 유지 시간보다 짧다 — 점검 A-3). */
export const JOURNEY_BATCH_BUDGET_MS = 90_000;

export async function advanceDueJourneyRuns(opts: { limit?: number; now?: Date; budgetMs?: number } = {}) {
  const startedReal = Date.now();
  const base = opts.now ?? new Date();
  const budget = opts.budgetMs ?? JOURNEY_BATCH_BUDGET_MS;
  const now = base;
  const leaseCut = new Date(now.getTime() - JOURNEY_LEASE_MS);
  const due = await prisma.journeyRun.findMany({
    where: {
      dueAt: { lte: now },
      OR: [
        { status: 'WAITING', OR: [{ lockedAt: null }, { lockedAt: { lt: leaseCut } }] },
        { status: 'RUNNING', lockedAt: { lt: leaseCut } },
      ],
    },
    orderBy: { dueAt: 'asc' },
    take: opts.limit ?? 300,
    select: { id: true },
  });
  const result = { picked: due.length, done: 0, waiting: 0, approval: 0, stopped: 0, failed: 0 };
  for (const r of due) {
    if (Date.now() - startedReal >= budget) break;
    // 단계 판단 시각도 실제 흐른 만큼 앞으로 간다(야간 경계·기한 판단이 배치 시작 시각에 묶이지 않게).
    const at = new Date(base.getTime() + (Date.now() - startedReal));
    const out = await advanceRun(r.id, at).catch((e) => {
      logger.error('저니 실행 진행 실패', { runId: r.id, message: (e as Error).message });
      return null;
    });
    if (!out) continue;
    if (out.status === 'DONE') result.done += 1;
    else if (out.status === 'WAITING') result.waiting += 1;
    else if (out.status === 'AWAITING_APPROVAL') result.approval += 1;
    else if (out.status === 'FAILED') result.failed += 1;
    else result.stopped += 1;
  }
  return result;
}

// ---------------------------------------------------------------------------
// 승인 처리기
// ---------------------------------------------------------------------------

async function onDecision(req: ApprovalRow, decision: 'APPROVE' | 'REJECT') {
  const runId = String(req.payload.runId ?? '');
  const stepKey = String(req.payload.stepKey ?? '');
  const run = await prisma.journeyRun.findFirst({ where: { id: runId, merchantId: req.merchantId } });
  if (!run) throw new ApprovalError('자동 안내 실행을 찾을 수 없습니다.');
  const ctx = (run.context ?? {}) as JourneyContext;
  if (run.status !== 'AWAITING_APPROVAL') {
    // 같은 결정이 이미 반영됐으면(앞선 처리가 끝났는데 승인 요청 기록만 실패해 되돌아온 경우) 성공으로 본다.
    const already = decision === 'APPROVE' ? ctx.approved?.[stepKey] : ctx.rejected?.[stepKey];
    if (already) return decision === 'APPROVE' ? '이미 승인해 진행 중인 안내입니다.' : undefined;
    throw new ApprovalError('이미 처리되었거나 취소된 안내입니다.');
  }
  const next: JourneyContext =
    decision === 'APPROVE'
      ? { ...ctx, approved: { ...(ctx.approved ?? {}), [stepKey]: true } }
      : { ...ctx, rejected: { ...(ctx.rejected ?? {}), [stepKey]: true } };
  const r = await prisma.journeyRun.updateMany({
    where: { id: run.id, status: 'AWAITING_APPROVAL' },
    data: { status: 'WAITING', dueAt: new Date(), context: next as Prisma.InputJsonValue },
  });
  if (r.count === 0) throw new ApprovalError('이미 처리된 안내입니다.');
  await prisma.journeyStepLog.create({
    data: {
      id: newId(), runId: run.id, stepIndex: run.stepIndex, stepKey, outcome: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
      merchantId: run.merchantId, payerId: run.payerId,
    },
  });
  const out = await advanceRun(run.id).catch((e) => {
    logger.warn('승인 후 저니 진행 실패 — 다음 배치에서 이어 갑니다', { runId: run.id, message: (e as Error).message });
    return null;
  });
  if (decision === 'REJECT') return;
  const last = await prisma.journeyStepLog.findFirst({ where: { runId: run.id, stepKey, outcome: { in: ['DONE', 'SKIPPED', 'BLOCKED', 'STOPPED'] } }, orderBy: { at: 'desc' } });
  if (!out) return '승인했습니다. 곧 발송됩니다.';
  if (last?.outcome === 'DONE') return `승인하고 보냈습니다. (${last.detail ?? ''})`;
  if (last?.outcome === 'BLOCKED') return `승인했습니다. ${last.detail ?? '보류'} — 가능해지면 보냅니다.`;
  return `승인했습니다. ${last?.detail ?? ''}`.trim();
}

/**
 * 결제가 환불되면 그 결제에서 시작한 진행 중 실행(대기·승인 대기)을 멈춘다(점검 A-M3).
 * 발송 직전 재확인(sendGuard)과 겹치는 이중 보호다. charge.refunded 소비자('journey-refund')가 부른다.
 */
export async function cancelRunsForRefundedCharge(ev: StoredDomainEvent) {
  if (ev.subjectType !== 'charge') return 'SKIPPED' as const;
  return cancelRunsForSubject(ev, 'charge', { error: '후원 환불', approval: '후원 환불로 취소', log: '후원이 환불되어 멈춤' });
}

/** 계좌이체 확정 취소(offline.reverted) → 그 기록에서 시작한 진행 중 실행을 멈춘다(2026-11-09 E). 발송 직전 재확인과 이중 보호. */
export async function cancelRunsForRevertedOffline(ev: StoredDomainEvent) {
  if (ev.subjectType !== 'offline_donation') return 'SKIPPED' as const;
  return cancelRunsForSubject(ev, 'offline_donation', { error: '계좌이체 확정 취소', approval: '계좌이체 확정 취소로 취소', log: '계좌이체 확정이 취소되어 멈춤' });
}

async function cancelRunsForSubject(ev: StoredDomainEvent, subjectType: string, text: { error: string; approval: string; log: string }) {
  const runs = await prisma.journeyRun.findMany({
    where: { merchantId: ev.merchantId, subjectType, subjectId: ev.subjectId, status: { in: ['WAITING', 'AWAITING_APPROVAL'] } },
    select: { id: true, journeyKey: true, stepIndex: true, payerId: true },
  });
  if (runs.length === 0) return 'SKIPPED' as const;
  for (const run of runs) {
    const r = await prisma.journeyRun.updateMany({
      where: { id: run.id, status: { in: ['WAITING', 'AWAITING_APPROVAL'] } },
      data: { status: 'CANCELED', finishedAt: new Date(), lockedAt: null, lockedBy: null, lastError: text.error },
    });
    if (r.count === 0) continue;
    const step = journeyDef(run.journeyKey)?.steps[run.stepIndex];
    if (step) await cancelApproval(`journey:${run.id}:${step.key}`, text.approval);
    await prisma.journeyStepLog.create({
      data: { id: newId(), runId: run.id, stepIndex: run.stepIndex, stepKey: step?.key ?? '-', outcome: 'STOPPED', detail: text.log, merchantId: ev.merchantId, payerId: run.payerId },
    });
  }
}

/**
 * 승인 기한이 지난 저니 실행 멈추기(2026-11-13 점검 A-L3). 승인 대기로 기한(14일) 넘게 머문 실행을 STOPPED 로 닫고
 * 남은 승인 요청을 취소한다. 기한이 생기기 전에 쌓인 승인 대기도 같은 기준(마지막 갱신 시각)으로 정리된다.
 */
export async function stopExpiredJourneyApprovals(now = new Date()) {
  const cut = new Date(now.getTime() - JOURNEY_APPROVAL_TTL_DAYS * 86_400_000);
  const runs = await prisma.journeyRun.findMany({
    where: { status: 'AWAITING_APPROVAL', updatedAt: { lt: cut } },
    select: { id: true, merchantId: true, journeyKey: true, stepIndex: true, payerId: true },
    take: 200,
  });
  let stopped = 0;
  for (const run of runs) {
    const r = await prisma.journeyRun.updateMany({
      where: { id: run.id, status: 'AWAITING_APPROVAL', updatedAt: { lt: cut } },
      data: { status: 'STOPPED', finishedAt: now, lockedAt: null, lockedBy: null, lastError: '승인 기한 지남' },
    });
    if (r.count === 0) continue;
    stopped += 1;
    const step = journeyDef(run.journeyKey)?.steps[run.stepIndex];
    if (step) await cancelApproval(`journey:${run.id}:${step.key}`, '승인 기한 지남');
    await prisma.journeyStepLog.create({
      data: { id: newId(), runId: run.id, stepIndex: run.stepIndex, stepKey: step?.key ?? '-', outcome: 'STOPPED', detail: `승인 기한(${JOURNEY_APPROVAL_TTL_DAYS}일)이 지나 멈춤`, merchantId: run.merchantId, payerId: run.payerId },
    });
  }
  return stopped;
}

/**
 * 막힌 실행 다시 하기(담당자, 승인 대기함 "다시 실행"). FAILED 실행만 조건부로 WAITING 으로 되돌려 같은 단계부터 다시 돈다.
 * 보낸 단계는 발송 중복 키(journey:{runId}:{stepKey})·문서 dedupeKey 로 다시 보내지 않는다. (2026-11-09 C1)
 */
export async function retryJourneyRun(merchantId: string, runId: string) {
  const r = await prisma.journeyRun.updateMany({
    where: { id: runId, merchantId, status: 'FAILED' },
    data: { status: 'WAITING', dueAt: new Date(), attempts: 0, lastError: null, finishedAt: null, lockedAt: null, lockedBy: null },
  });
  if (r.count !== 1) throw new JourneyError('다시 실행할 수 있는 안내가 아닙니다(이미 다시 실행했거나 끝났습니다).');
  const run = await prisma.journeyRun.findUniqueOrThrow({ where: { id: runId }, select: { stepIndex: true, journeyKey: true, payerId: true } });
  await prisma.journeyStepLog.create({
    data: { id: newId(), runId, stepIndex: run.stepIndex, stepKey: journeyDef(run.journeyKey)?.steps[run.stepIndex]?.key ?? '-', outcome: 'RETRY', detail: '담당자가 다시 실행', merchantId, payerId: run.payerId },
  });
  return advanceRun(runId).catch((e) => {
    logger.warn('다시 실행 진행 실패 — 배치가 이어 갑니다', { runId, message: (e as Error).message });
    return null;
  });
}

/** 실행 취소(담당자): 대기·승인 대기 중인 실행을 멈춘다. */
export async function cancelJourneyRun(merchantId: string, runId: string) {
  const run = await prisma.journeyRun.findFirst({ where: { id: runId, merchantId } });
  if (!run) throw new JourneyError('실행을 찾을 수 없습니다.');
  const r = await prisma.journeyRun.updateMany({ where: { id: runId, status: { in: ['WAITING', 'AWAITING_APPROVAL'] } }, data: { status: 'CANCELED', finishedAt: new Date(), lockedAt: null, lockedBy: null } });
  if (r.count === 0) throw new JourneyError('진행 중인 실행만 취소할 수 있습니다.');
  const step = journeyDef(run.journeyKey)?.steps[run.stepIndex];
  if (step) await cancelApproval(`journey:${run.id}:${step.key}`, '실행 취소');
  await prisma.journeyStepLog.create({ data: { id: newId(), runId, stepIndex: run.stepIndex, stepKey: step?.key ?? '-', outcome: 'STOPPED', detail: '담당자가 취소', merchantId, payerId: run.payerId } });
}

// ---------------------------------------------------------------------------
// 등록
// ---------------------------------------------------------------------------

let registered = false;
export function registerJourneyEngine() {
  if (registered) return;
  registered = true;
  const types = [...new Set(JOURNEYS.flatMap((j) => j.triggers))];
  registerConsumer({
    name: 'journeys',
    types,
    async handle(ev) {
      const ids = await startJourneysForEvent(ev);
      if (ids.length === 0) return 'SKIPPED';
      // 바로 첫 단계까지 진행한다. 진행 실패는 이벤트 처리 실패가 아니다(실행이 따로 재시도한다).
      for (const id of ids) {
        await advanceRun(id).catch((e) => logger.warn('저니 첫 진행 실패 — 배치가 이어 갑니다', { runId: id, message: (e as Error).message }));
      }
    },
  });
  registerConsumer({ name: 'journey-refund', types: ['charge.refunded'], handle: cancelRunsForRefundedCharge });
  registerConsumer({ name: 'journey-offline-revert', types: ['offline.reverted'], handle: cancelRunsForRevertedOffline });
  registerApprovalHandler('JOURNEY_STEP', {
    onApprove: (req) => onDecision(req, 'APPROVE'),
    onReject: async (req) => {
      await onDecision(req, 'REJECT');
    },
  });
}

/** 기관 화면 집계: 최근 30일 저니별 상태 수 */
export async function journeyStats(merchantId: string, since = new Date(Date.now() - 30 * 86_400_000)) {
  const g = await prisma.journeyRun.groupBy({ by: ['journeyKey', 'status'], where: { merchantId, startedAt: { gte: since } }, _count: { _all: true } });
  const sent = await prisma.journeyStepLog.groupBy({ by: ['stepKey'], where: { merchantId, sent: true, at: { gte: since } }, _count: { _all: true } });
  return { runs: g, sent: new Map(sent.map((s) => [s.stepKey, s._count._all])) };
}
