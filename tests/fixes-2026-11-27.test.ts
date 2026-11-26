import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ redirect: () => undefined, notFound: () => undefined }));

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { kstMonthKey } from '@/lib/datetime';
import { clearMockOutbox, readMockOutbox } from '@/server/adapters/mt';
import { resetDb, seedBasics, seedRegisteredPayer, inboundAndPay, moPayload, type Fixture } from './helpers';
import { CRON_JOBS } from '@/server/cron-registry';
import { isCatchUpHour, isCronDue } from '@/server/cron-runner';
import { alertLateCronJobs, lateCronJobs, PROCESS_STARTED_AT } from '@/server/services/cron-health';
import { monthRange, previousMonthKey, runMonthlyReceipts } from '@/server/services/monthly-notice';
import { receiptCandidates, upsertReceiptProfile } from '@/server/services/receipts';
import { registerDefaultConsumers } from '@/server/services/event-consumers';
import { advanceRun, journeySendKey } from '@/server/services/journeys/engine';

/**
 * 2026-11-27 전체 점검 조치 회귀 테스트.
 * 보고서: docs/2026-11-27_전체점검_조치보고서.md
 * L-4(종결 건 입고일 정정 거절)는 바자회 준비 과정이 길어 tests/fixes-2026-11-13.test.ts 의 B-H1 정정 테스트 끝에 붙였다.
 */

let fx: Fixture;
const RESIDENT = '900101-1234568';
const DAY = 86_400_000;

async function makeAdmin() {
  const u = await prisma.user.create({ data: { id: newId(), email: `admin-${newId()}@test.kr`, name: '관리자', role: 'ADMIN' } });
  await prisma.adminProfile.create({ data: { id: newId(), userId: u.id, permission: 'SUPER_ADMIN' } });
  return u.id;
}

beforeEach(async () => {
  await resetDb();
  fx = await seedBasics({ paymentMode: 'CONFIRM_LINK' });
  await prisma.termsVersion.create({
    data: { id: newId(), type: 'RECEIPT_ISSUANCE', version: '1.0', title: '영수증 동의', content: '테스트', required: false, effectiveFrom: new Date('2026-01-01') },
  });
  registerDefaultConsumers();
  clearMockOutbox();
});

// ===========================================================================
describe('M-1 서버를 켠 직후 거짓 배치 지연 알림', () => {
  it('꺼져 있던 동안의 공백은 지연이 아니다 — 기준은 마지막 실행과 기동 시각 중 늦은 쪽', async () => {
    await makeAdmin();
    const now = new Date();
    // PC 를 밤새 꺼 두었다: 모든 배치의 마지막 실행이 10시간 전
    for (const j of CRON_JOBS.slice(0, 8)) {
      const t = new Date(now.getTime() - 10 * 3_600_000);
      await prisma.cronHeartbeat.create({ data: { name: j.name, lastStartedAt: t, lastFinishedAt: t, lastOk: true } });
    }
    const justStarted = { processStartedAt: new Date(now.getTime() - 60_000) };
    expect(await lateCronJobs(now, justStarted)).toEqual([]);
    expect(await alertLateCronJobs(now, justStarted)).toBe(0);
    expect(await prisma.notification.count({ where: { title: { startsWith: '배치' } } })).toBe(0);

    // 켠 뒤 5분(또는 주기의 3배 중 긴 쪽)이 지나도 1분 배치(events)가 돌지 않으면 그때는 지연
    const later = new Date(now.getTime() + 6 * 60_000);
    expect((await lateCronJobs(later, justStarted)).map((l) => l.name)).toContain('events');
    // 마지막 실행이 실패면 기동 직후에도 실패로 알린다(지연과 별개)
    await prisma.cronHeartbeat.update({ where: { name: 'events' }, data: { lastOk: false } });
    expect((await lateCronJobs(now, justStarted)).map((l) => `${l.name}:${l.reason}`)).toEqual(['events:FAILED']);
  });

  it('기동 시각은 프로세스 시작 시각으로 고정된다', () => {
    expect(PROCESS_STARTED_AT.getTime()).toBeLessThanOrEqual(Date.now());
    expect(Date.now() - PROCESS_STARTED_AT.getTime()).toBeLessThan(24 * 3_600_000);
  });
});

// ===========================================================================
describe('M-2 매월 영수증 — 이번 달 후원은 다음 달에 한 장으로', () => {
  it('1~5일 매일 돌아도 이번 달 후원은 묶지 않고, 다음 달 실행이 지난달 후원 전체를 한 장으로 발급한다', async () => {
    await prisma.merchantProfile.update({
      where: { id: fx.merchantId },
      data: { businessNo: '1234567890', representativeName: '김대표', address: '서울시 중구 1', designatedDonee: true, designatedDoneeVerifiedAt: new Date(), receiptCycle: 'MONTHLY' },
    });
    const payer = await seedRegisteredPayer(fx.payerPhone);
    expect((await upsertReceiptProfile(payer.id, { legalName: '홍길동', residentNo: RESIDENT, hometaxOptIn: true })).ok).toBe(true);
    await inboundAndPay(moPayload({ to: fx.moNumber, from: fx.payerPhone, text: '후원' }), fx.merchantId);
    const { start: lastStart } = monthRange(previousMonthKey());
    await prisma.charge.updateMany({ where: { merchantId: fx.merchantId }, data: { paidAt: new Date(lastStart.getTime() + DAY) } });
    // 이번 달 후원(오늘)
    await inboundAndPay(moPayload({ to: fx.moNumber, from: fx.payerPhone, text: '응원' }), fx.merchantId);
    const charges = await prisma.charge.findMany({ where: { merchantId: fx.merchantId, payerId: payer.id }, orderBy: { paidAt: 'asc' } });
    expect(charges).toHaveLength(2);
    const [lastMonthCharge, thisMonthCharge] = charges as [(typeof charges)[number], (typeof charges)[number]];

    // 이번 달 실행(두 번 돌아도) — 지난달 1건만, 이번 달 후원은 남는다
    const now = new Date();
    expect((await runMonthlyReceipts(now)).issued).toBe(1);
    expect((await runMonthlyReceipts(now)).issued).toBe(0);
    const first = await prisma.donationReceipt.findFirstOrThrow({ where: { payerId: payer.id } });
    expect(first.totalAmount).toBe(lastMonthCharge.amount);
    expect(JSON.stringify(first.items)).not.toContain(thisMonthCharge.id);

    // 기관 대장(직접 발급)은 예전처럼 연도 전체를 본다 — 이번 달 후원이 발급 대상으로 보인다
    const year = Number(kstMonthKey(thisMonthCharge.paidAt!).slice(0, 4));
    expect((await receiptCandidates(fx.merchantId, year)).find((c) => c.payerId === payer.id)?.amount).toBe(thisMonthCharge.amount);

    // 다음 달 1일 실행 — 이번 달 후원이 한 장으로
    const nextMonthFirst = new Date(monthRange(kstMonthKey(now)).end.getTime() + 3_600_000);
    expect((await runMonthlyReceipts(nextMonthFirst)).issued).toBe(1);
    const all = await prisma.donationReceipt.findMany({ where: { payerId: payer.id, status: 'ISSUED' }, orderBy: { issuedAt: 'asc' } });
    expect(all).toHaveLength(2);
    expect(all[1]!.totalAmount).toBe(thisMonthCharge.amount);
  });
});

// ===========================================================================
describe('L-2 밤에 켠 서버의 따라잡기', () => {
  const at = (s: string) => new Date(s);
  const recurring = { dailyAtKst: ['10:00', '12:00', '14:00'] };

  it('예정에서 1시간 넘게 늦은 따라잡기는 KST 08~21시에만', () => {
    expect(isCatchUpHour(at('2026-11-27T13:00:00Z'))).toBe(false); // 22시
    expect(isCatchUpHour(at('2026-11-27T23:00:00Z'))).toBe(true); // 다음 날 08시
    expect(isCatchUpHour(at('2026-11-27T11:59:00Z'))).toBe(true); // 20:59
    // 14시 출금을 놓치고 22시에 켬 → 지금 출금하지 않는다
    expect(isCronDue(recurring, at('2026-11-27T13:00:00Z'), at('2026-11-26T05:00:00Z'))).toBe(false);
    // 다음 날 08시 → 하루 안이라 따라잡는다
    expect(isCronDue(recurring, at('2026-11-27T23:00:00Z'), at('2026-11-26T05:00:00Z'))).toBe(true);
    // 제시각(1시간 안)은 시각 제한이 없다 — 새벽 03시 배치
    expect(isCronDue({ dailyAtKst: ['03:00'] }, at('2026-11-27T18:10:00Z'), at('2026-11-26T18:00:05Z'))).toBe(true);
    // 새벽 03시 배치를 놓치고 05시에 켬 → 08시까지 기다린다
    expect(isCronDue({ dailyAtKst: ['03:00'] }, at('2026-11-27T20:00:00Z'), at('2026-11-26T18:00:05Z'))).toBe(false);
    expect(isCronDue({ dailyAtKst: ['03:00'] }, at('2026-11-27T23:00:00Z'), at('2026-11-26T18:00:05Z'))).toBe(true);
  });
});

// ===========================================================================
describe('L-3 저니 발송 예약이 SENDING 으로 남은 경우', () => {
  it('다시 보내지 않고 같은 예약 행을 결과 미확인(UNKNOWN)으로 닫는다(새 기록·새 문자 없음)', async () => {
    const payer = await seedRegisteredPayer(fx.payerPhone);
    const run = await prisma.journeyRun.create({
      data: { id: newId(), merchantId: fx.merchantId, journeyKey: 'volunteer-thanks', triggerKey: `t:${newId()}`, payerId: payer.id, subjectType: 'volunteer_activity', subjectId: 'x', context: { totalMinutes: 120 } },
    });
    const reserved = await prisma.journeyStepLog.create({
      data: { id: newId(), runId: run.id, stepIndex: 0, stepKey: 'volunteer-thanks-msg', outcome: 'SENDING', sent: true, dedupeKey: journeySendKey(run.id, 'volunteer-thanks-msg'), merchantId: fx.merchantId, payerId: payer.id },
    });
    await advanceRun(run.id);
    const logs = await prisma.journeyStepLog.findMany({ where: { runId: run.id, stepKey: 'volunteer-thanks-msg' } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ id: reserved.id, outcome: 'UNKNOWN' });
    expect(readMockOutbox(10).filter((m) => m.template === 'VOLUNTEER_THANKS')).toHaveLength(0);
    // 실행은 다음 단계로 넘어갔다(같은 단계에 멈추지 않음)
    const after = await prisma.journeyRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.stepIndex > 0 || after.status !== 'RUNNING').toBe(true);
  });
});

// ===========================================================================
describe('L-5 AWS 등록 명령 초안', () => {
  it('규칙 + API 목적지 형식이고, 1분보다 짧은 배치는 등록하지 않는다', () => {
    const out = execFileSync(path.join(process.cwd(), 'node_modules/.bin/tsx'), ['tools/cron-schedule.ts', '--aws'], { encoding: 'utf8' });
    expect(out).not.toMatch(/aws scheduler/);
    for (const j of CRON_JOBS) {
      const slug = j.path.replace(/^\/api\/cron\//, '');
      if (j.name === 'emma-mo') {
        expect(out).not.toContain(`--name givesign-emma-mo `);
        expect(out).toMatch(/# emma-mo: .*등록하지 않음/);
        continue;
      }
      expect(out, j.name).toContain(`aws events put-rule --name givesign-${j.name} --schedule-expression "${j.eventBridge}"`);
      expect(out, j.name).toContain(`"PathParameterValues":["${slug}"]`);
    }
  }, 30_000);
});
