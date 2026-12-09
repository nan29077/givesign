'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { prisma } from '@/server/db';
import { clientIpFrom, consumeRateLimit } from '@/server/rate-limit';
import { logger } from '@/lib/logger';
import { featureVolunteerEnabled } from '@/lib/env';
import { currentAttribution } from '@/server/attribution';
import { findDonationOrg, getDonorMember } from '@/server/services/donor-members';
import { MemberFlowError, ensureMemberPayer, memberPayer, startMemberRegistration } from '@/server/services/donor-member-flow';
import { createRecurringDonation } from '@/server/services/recurring';
import { applyVolunteer, withdrawVolunteer, VolunteerError } from '@/server/services/volunteers';
import { StepUpError, StepUpRequiredError, assertStepUp } from '@/server/services/self-service-stepup';
import { marketingChecked, recordMarketingConsentIfChecked } from '@/server/services/marketing-consent';
import type { SelfServiceState } from '@/app/actions/self-service';

/**
 * 기관 후원 회원 화면 안에서 하는 신청 (2026-12-09) — 정기후원 신청 · 결제수단 등록 시작 · 자원봉사 신청/철회.
 * 모든 액션은 폼의 기관 코드로 기관을 다시 찾고, 그 기관 회원 세션만 인정한다. 범위는 그 기관 하나다.
 * 신청은 기존 업무 함수를 그대로 부른다(한도·중복·약관·정원 규칙 무변경).
 */

const text = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === 'string' ? v.trim() : '';
};

async function meta() {
  const h = await headers();
  return { ip: clientIpFrom((n) => h.get(n)) ?? undefined, userAgent: h.get('user-agent') ?? undefined };
}

async function resolveMember(f: FormData) {
  const org = await findDonationOrg(text(f, 'code'));
  const member = org ? await getDonorMember(org) : null;
  if (!org || !member) return null;
  return { org, member };
}

function fail(e: unknown): SelfServiceState {
  if (e instanceof StepUpRequiredError) return { ok: false, needStepUp: true, message: e.message };
  if (e instanceof StepUpError || e instanceof MemberFlowError || e instanceof VolunteerError) return { ok: false, message: e.message };
  logger.error('기관 후원 회원 신청 처리 오류', { message: (e as Error)?.message });
  return { ok: false, message: '처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
}

/** 결제수단(계좌) 등록 시작 → 등록 화면으로 이동 */
export async function memberRegisterStartAction(_prev: SelfServiceState, f: FormData): Promise<SelfServiceState> {
  const r = await resolveMember(f);
  if (!r) return { ok: false, message: '로그인이 필요합니다.' };
  const limited = await consumeRateLimit('member-register-start', r.member.id, 10, 600);
  if (!limited.ok) return { ok: false, message: '요청이 너무 잦습니다. 잠시 후 다시 시도해 주세요.' };
  try {
    const href = await startMemberRegistration(r.member);
    return { ok: true, message: '결제수단 등록 화면으로 이동합니다. 등록을 마친 뒤 이 화면으로 돌아와 주세요.', redirectTo: href };
  } catch (e) {
    return fail(e);
  }
}

/** 정기후원 신청. 매월 자동 출금을 시작하는 일이라 휴대폰 재확인(10분) 뒤에만 받는다. */
export async function memberRecurringCreateAction(_prev: SelfServiceState, f: FormData): Promise<SelfServiceState> {
  const r = await resolveMember(f);
  if (!r) return { ok: false, message: '로그인이 필요합니다.' };
  if (!f.get('agree')) return { ok: false, message: '정기후원 자동 출금 동의에 체크해 주세요.' };
  const amountRaw = (text(f, 'amount') || text(f, 'preset')).replace(/[,\s원]/g, '');
  if (!/^\d{1,9}$/.test(amountRaw)) return { ok: false, message: '후원 금액을 숫자로 입력해 주세요.' };
  const limited = await consumeRateLimit('member-recurring-create', r.member.id, 10, 600);
  if (!limited.ok) return { ok: false, message: '요청이 너무 잦습니다. 잠시 후 다시 시도해 주세요.' };
  const base = `/donate/${r.org.code}`;
  try {
    const payer = await memberPayer(r.member);
    if (!payer) return { ok: false, message: '휴대폰 번호를 먼저 인증하고 결제수단을 등록해 주세요.' };
    await assertStepUp({ kind: 'MEMBER', memberId: r.member.id });
    const m = await meta();
    const attribution = await currentAttribution();
    const res = await createRecurringDonation({
      payerId: payer.payerId,
      merchantId: r.org.id,
      campaignId: text(f, 'campaignId') || null,
      amount: BigInt(amountRaw),
      dayOfMonth: Number(text(f, 'dayOfMonth')),
      message: text(f, 'message'),
      anonymous: Boolean(f.get('anonymous')),
      ...m,
      source: attribution?.source ?? null,
      contentItemId: attribution?.contentItemId ?? null,
    });
    if (!res.ok) return { ok: false, message: res.message };
    await recordMarketingConsentIfChecked(marketingChecked(f.get('marketingConsent')), { payerId: payer.payerId, merchantId: r.org.id, source: 'DONATE', ...m });
    // 여기서 revalidatePath 를 부르지 않는다: 부르면 지금 화면(신청서)이 "이미 등록됨" 으로 다시 그려지며 폼이 사라져
    // 아래 이동(redirectTo)이 실행되지 않는다. 회원 화면은 모두 요청마다 새로 그리므로(force-dynamic) 이동한 화면은 최신이다.
    return { ok: true, message: `정기후원이 등록되었습니다. 첫 출금은 ${res.firstDate} 입니다.`, redirectTo: `${base}/my/recurring` };
  } catch (e) {
    return fail(e);
  }
}

/** 자원봉사 신청(일반 신청·모집 공고 회차 신청). 그 기관에만 신청한다. */
export async function memberVolunteerApplyAction(_prev: SelfServiceState, f: FormData): Promise<SelfServiceState> {
  if (!featureVolunteerEnabled()) return { ok: false, message: '자원봉사 신청을 받지 않는 중입니다.' };
  const r = await resolveMember(f);
  if (!r) return { ok: false, message: '로그인이 필요합니다.' };
  const limited = await consumeRateLimit('member-volunteer-apply', r.member.id, 10, 600);
  if (!limited.ok) return { ok: false, message: '요청이 너무 잦습니다. 잠시 후 다시 시도해 주세요.' };
  const base = `/donate/${r.org.code}`;
  try {
    const payer = await ensureMemberPayer(r.member);
    const m = await meta();
    const attribution = await currentAttribution();
    await applyVolunteer({
      payerId: payer.payerId,
      merchantId: r.org.id,
      interests: f.getAll('interests').map(String),
      availableDays: f.getAll('days').map(String),
      timeSlot: text(f, 'timeSlot') || null,
      experience: text(f, 'experience'),
      emergencyName: text(f, 'emergencyName'),
      emergencyPhone: text(f, 'emergencyPhone'),
      wish: text(f, 'wish'),
      message: text(f, 'message'),
      safetyPledge: Boolean(f.get('safetyPledge')),
      agree: Boolean(f.get('agree')),
      source: attribution?.source ?? 'WEB',
      contentItemId: attribution?.contentItemId ?? null,
      postingId: text(f, 'postingId') || null,
      shiftId: text(f, 'shiftId') || null,
      meta: m,
    });
    await recordMarketingConsentIfChecked(marketingChecked(f.get('marketingConsent')), {
      payerId: payer.payerId, merchantId: r.org.id, source: 'VOLUNTEER', wordingTail: '신청할 수 있습니다', ip: m.ip ?? null, userAgent: m.userAgent ?? null,
    });
    // revalidatePath 를 부르지 않는 이유는 정기후원 신청과 같다(폼이 사라져 이동이 실행되지 않음).
    return { ok: true, message: '자원봉사 신청이 접수되었습니다. 기관이 확인한 뒤 일정을 안내해 드립니다.', redirectTo: `${base}/my/volunteer` };
  } catch (e) {
    return fail(e);
  }
}

/** 자원봉사 신청 철회 — 이 기관에 한 내 신청만 */
export async function memberVolunteerWithdrawAction(_prev: SelfServiceState, f: FormData): Promise<SelfServiceState> {
  const r = await resolveMember(f);
  if (!r) return { ok: false, message: '로그인이 필요합니다.' };
  try {
    const payer = await memberPayer(r.member);
    if (!payer) return { ok: false, message: '철회할 수 있는 신청이 없습니다.' };
    const id = text(f, 'id');
    // 범위 확인: 이 후원자가 이 기관에 한 신청이어야 한다(다른 기관 신청 id 는 없는 것으로 본다).
    const own = await prisma.volunteerApplication.findFirst({ where: { id, payerId: payer.payerId, merchantId: r.org.id }, select: { id: true } });
    if (!own) return { ok: false, message: '철회할 수 있는 신청이 없습니다.' };
    await withdrawVolunteer(payer.payerId, own.id);
    revalidatePath(`/donate/${r.org.code}/my/volunteer`);
    return { ok: true, message: '신청을 철회했습니다.' };
  } catch (e) {
    return fail(e);
  }
}
