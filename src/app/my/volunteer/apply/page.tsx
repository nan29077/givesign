import { notFound } from 'next/navigation';
import { requirePayerContext, NO_PAYER_TITLE, NO_PAYER_DESC } from '@/components/my/payer';
import { prisma } from '@/server/db';
import { featureVolunteerEnabled } from '@/lib/env';
import { normalizeMerchantCode } from '@/lib/id';
import { Card, EmptyState, LinkButton } from '@/components/ui';
import { DonorActionForm } from '@/components/my/donor-action-form';
import { applyVolunteerAction } from '@/app/actions/volunteer';
import { currentTermsDoc } from '@/server/services/terms';
import { PickOrgNotice } from '@/components/my/pick-org-notice';
import { getPublicPosting } from '@/server/services/volunteer-postings';
import { dateKeyOf, weekdayCode } from '@/lib/volunteer-schedule';
import { VolunteerApplyFields } from '@/components/volunteer/apply-fields';

export const dynamic = 'force-dynamic';

/**
 * 자원봉사 신청서. 문자 '봉사' 회신 링크·후원페이지·SNS 링크에서 ?merchant=코드 로 들어온다.
 * 모집 공고에서 오면 ?posting=&shift= 가 붙고, 공고·회차를 보여 주며 함께 제출한다(정원·기간은 서버가 다시 확인).
 */
export default async function VolunteerApplyPage({ searchParams }: { searchParams: Promise<{ merchant?: string; posting?: string; shift?: string }> }) {
  if (!featureVolunteerEnabled()) notFound();
  const sp = await searchParams;
  const code = normalizeMerchantCode(sp.merchant ?? '');
  // 기관 지정 없이 열면 404 대신 기관을 고르는 길을 안내한다(점검 F 화면 순회).
  if (!code) return <PickOrgNotice kind="volunteer" />;
  const postingParam = (sp.posting ?? '').trim().slice(0, 40);
  const shiftParam = (sp.shift ?? '').trim().slice(0, 40);
  const nextQs = `merchant=${encodeURIComponent(sp.merchant ?? '')}${postingParam ? `&posting=${encodeURIComponent(postingParam)}` : ''}${shiftParam ? `&shift=${encodeURIComponent(shiftParam)}` : ''}`;
  const { payerId } = await requirePayerContext(`/my/volunteer/apply?${nextQs}`);
  const merchant = await prisma.merchantProfile.findFirst({ where: { code, status: 'APPROVED' }, select: { id: true, code: true, displayName: true } });
  if (!merchant) return <PickOrgNotice kind="volunteer" unknownCode />;
  if (!payerId) {
    return (
      <>
        <EmptyState title={NO_PAYER_TITLE} description={NO_PAYER_DESC} />
        <div className="mt-4"><LinkButton href="/my/account#phone-link" size="md" className="w-full">휴대폰 번호 연결하기</LinkButton></div>
      </>
    );
  }
  const posting = postingParam ? await getPublicPosting(merchant.id, postingParam) : null;
  if (postingParam && !posting) {
    return <EmptyState title="모집이 끝났거나 찾을 수 없는 공고입니다" description="기관 후원페이지에서 지금 모집 중인 자원봉사를 확인해 주세요." action={<LinkButton href={`/donate/${merchant.code}`}>후원페이지로</LinkButton>} />;
  }
  const pickedShift = posting?.shifts.find((s) => s.id === shiftParam) ?? null;
  const [terms, existing, profile, myShiftApps] = await Promise.all([
    currentTermsDoc('VOLUNTEER_PRIVACY'),
    // 일반 신청(회차 없음)은 기관당 1건. 회차 신청은 회차마다 따로 받는다.
    posting ? null : prisma.volunteerApplication.findFirst({ where: { payerId, merchantId: merchant.id, shiftId: null, status: { in: ['RECEIVED', 'APPROVED'] } }, select: { id: true } }),
    prisma.volunteerProfile.findUnique({ where: { payerId } }),
    posting ? prisma.volunteerApplication.findMany({ where: { payerId, postingId: posting.id, status: { in: ['RECEIVED', 'APPROVED'] } }, select: { shiftId: true } }) : [],
  ]);
  const appliedShiftIds = new Set(myShiftApps.map((a) => a.shiftId));
  const defaultInterests = new Set([...(profile?.interests ?? []), ...(posting ? [posting.interest] : [])]);
  const defaultDays = new Set([...(profile?.availableDays ?? []), ...(pickedShift ? [weekdayCode(dateKeyOf(pickedShift.shiftDate))] : [])]);
  if (existing) {
    return <EmptyState title="이미 진행 중인 신청이 있습니다" description="봉사 탭에서 진행 상황과 배정 안내를 확인해 주세요." action={<LinkButton href="/my/volunteer">봉사 탭으로</LinkButton>} />;
  }
  return (
    <div className="space-y-4">
      <Card>
        <p className="text-[12px] font-bold text-ink-400">자원봉사 신청</p>
        <h2 className="mt-1 text-[20px] font-black text-ink-900">{merchant.displayName}</h2>
        {posting ? (
          <>
            <p className="mt-2 text-[15px] font-extrabold text-ink-900">{posting.title}</p>
            <p className="mt-0.5 text-[12.5px] text-ink-500">{posting.interest} · {posting.place}{posting.requirements ? ` · ${posting.requirements}` : ''}</p>
          </>
        ) : (
          <p className="mt-1 text-[13px] text-ink-500">가능한 분야와 시간을 알려 주시면 기관 담당자가 확인한 뒤 일정을 안내해 드립니다.</p>
        )}
      </Card>
      <Card>
        <DonorActionForm action={applyVolunteerAction} submitLabel="신청서 제출" size="lg">
          <input type="hidden" name="merchantCode" value={merchant.code} />
          <VolunteerApplyFields
            merchant={merchant}
            posting={posting}
            pickedShift={pickedShift}
            appliedShiftIds={appliedShiftIds}
            defaultInterests={defaultInterests}
            defaultDays={defaultDays}
            profile={profile}
            terms={terms}
          />
        </DonorActionForm>
      </Card>
    </div>
  );
}
