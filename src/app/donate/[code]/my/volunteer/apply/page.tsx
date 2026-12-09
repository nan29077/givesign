import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { prisma } from '@/server/db';
import { featureVolunteerEnabled } from '@/lib/env';
import { DonorShell } from '@/components/public/donor-shell';
import { SelfServiceForm } from '@/components/self-service/self-service-forms';
import { VolunteerApplyFields } from '@/components/volunteer/apply-fields';
import { memberVolunteerApplyAction } from '@/app/actions/member-flow';
import { memberPayer } from '@/server/services/donor-member-flow';
import { currentTermsDoc } from '@/server/services/terms';
import { getPublicPosting } from '@/server/services/volunteer-postings';
import { dateKeyOf, weekdayCode } from '@/lib/volunteer-schedule';
import { MemberMyNav, NeedPhoneNotice, loadMemberSelf } from '../../_member';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '자원봉사 신청', robots: { index: false } };

/**
 * 기관 후원 회원 — 자원봉사 신청서 (2026-12-09). 이 기관에만 신청한다.
 * 모집 공고에서 오면 ?posting=&shift= 가 붙는다(정원·기간은 제출 때 서버가 다시 확인).
 * 신청은 통합 화면과 같은 applyVolunteer 로 한다. 휴대폰 인증을 마친 회원만 신청할 수 있다.
 */
export default async function MemberVolunteerApplyPage({ params, searchParams }: { params: Promise<{ code: string }>; searchParams: Promise<{ posting?: string; shift?: string }> }) {
  if (!featureVolunteerEnabled()) notFound();
  const { code } = await params;
  const sp = await searchParams;
  const postingParam = (sp.posting ?? '').trim().slice(0, 40);
  const shiftParam = (sp.shift ?? '').trim().slice(0, 40);
  const qs = `${postingParam ? `?posting=${encodeURIComponent(postingParam)}${shiftParam ? `&shift=${encodeURIComponent(shiftParam)}` : ''}` : ''}`;
  const { ctx, me, base } = await loadMemberSelf(code, `/volunteer/apply${qs}`);
  const posting = postingParam ? await getPublicPosting(ctx.org.id, postingParam) : null;
  const pickedShift = posting?.shifts.find((s) => s.id === shiftParam) ?? null;
  const payer = me.phoneVerified ? await memberPayer(me) : null;
  const [terms, existing, profile, myShiftApps] = await Promise.all([
    currentTermsDoc('VOLUNTEER_PRIVACY'),
    // 일반 신청(회차 없음)은 기관당 1건. 회차 신청은 회차마다 따로 받는다.
    !posting && payer ? prisma.volunteerApplication.findFirst({ where: { payerId: payer.payerId, merchantId: ctx.org.id, shiftId: null, status: { in: ['RECEIVED', 'APPROVED'] } }, select: { id: true } }) : null,
    payer ? prisma.volunteerProfile.findUnique({ where: { payerId: payer.payerId } }) : null,
    posting && payer ? prisma.volunteerApplication.findMany({ where: { payerId: payer.payerId, postingId: posting.id, status: { in: ['RECEIVED', 'APPROVED'] } }, select: { shiftId: true } }) : [],
  ]);
  const appliedShiftIds = new Set<string | null>(myShiftApps.map((a) => a.shiftId));
  const defaultInterests = new Set<string>([...(profile?.interests ?? []), ...(posting ? [posting.interest] : [])]);
  const defaultDays = new Set<string>([...(profile?.availableDays ?? []), ...(pickedShift ? [weekdayCode(dateKeyOf(pickedShift.shiftDate))] : [])]);

  return (
    <DonorShell org={ctx.shellOrg} viewer={me} active="my" color={ctx.color} backgroundUrl={ctx.backgroundUrl}>
      <div className="space-y-4 px-4 pt-6 text-[16px] sm:px-7">
        <MemberMyNav base={base} active="volunteer" color={ctx.color} />
        <h1 className="text-[22px] font-black text-ink-900">{ctx.org.displayName} 자원봉사 신청</h1>
        {postingParam && !posting ? (
          <div className="rounded-[24px] border border-ink-100 bg-white p-5 text-[16px] leading-relaxed text-ink-700">
            모집이 끝났거나 찾을 수 없는 공고입니다. <Link href={base} className="font-bold underline" style={{ color: ctx.color }}>후원페이지에서 지금 모집 중인 자원봉사 보기</Link>
          </div>
        ) : !me.phoneVerified ? (
          <NeedPhoneNotice base={base} />
        ) : existing ? (
          <div className="rounded-[24px] border border-ink-100 bg-white p-5 text-[16px] leading-relaxed text-ink-700">
            이미 진행 중인 신청이 있습니다. <Link href={`${base}/my/volunteer`} className="font-bold underline" style={{ color: ctx.color }}>자원봉사에서 진행 상황 보기</Link>
          </div>
        ) : (
          <>
            {posting ? (
              <div className="rounded-[24px] border border-ink-100 bg-white p-5">
                <p className="text-[17px] font-extrabold text-ink-900">{posting.title}</p>
                <p className="mt-0.5 text-[14px] text-ink-500">{posting.interest} · {posting.place}{posting.requirements ? ` · ${posting.requirements}` : ''}</p>
              </div>
            ) : (
              <p className="text-[15px] leading-relaxed text-ink-600">가능한 분야와 시간을 알려 주시면 기관 담당자가 확인한 뒤 일정을 안내해 드립니다.</p>
            )}
            <div className="rounded-[24px] border border-ink-100 bg-white p-5">
              <SelfServiceForm action={memberVolunteerApplyAction} code={ctx.org.code} submitLabel="신청서 제출">
                <VolunteerApplyFields
                  merchant={ctx.org}
                  posting={posting}
                  pickedShift={pickedShift}
                  appliedShiftIds={appliedShiftIds}
                  defaultInterests={defaultInterests}
                  defaultDays={defaultDays}
                  profile={profile}
                  terms={terms}
                />
              </SelfServiceForm>
            </div>
          </>
        )}
      </div>
    </DonorShell>
  );
}
