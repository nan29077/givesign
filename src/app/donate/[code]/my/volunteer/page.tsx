import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { prisma } from '@/server/db';
import { featureVolunteerEnabled } from '@/lib/env';
import { DonorShell } from '@/components/public/donor-shell';
import { Badge } from '@/components/ui';
import { SelfServiceForm } from '@/components/self-service/self-service-forms';
import { memberVolunteerWithdrawAction } from '@/app/actions/member-flow';
import { memberPayer } from '@/server/services/donor-member-flow';
import { VOLUNTEER_STATUS_LABEL } from '@/server/services/volunteers';
import { formatKst } from '@/lib/datetime';
import { shiftWhenLabel } from '@/lib/volunteer-schedule';
import { MemberMyNav, NeedPhoneNotice, loadMemberSelf } from '../_member';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '자원봉사', robots: { index: false } };

/**
 * 기관 후원 회원 — 자원봉사 (2026-12-09). 이 기관에 한 신청·배정 안내·활동 기록만 보인다(인증한 번호의 후원자 기준).
 * 다른 기관 봉사는 보이지 않는다.
 */
export default async function MemberVolunteerPage({ params }: { params: Promise<{ code: string }> }) {
  if (!featureVolunteerEnabled()) notFound();
  const { code } = await params;
  const { ctx, me, base } = await loadMemberSelf(code, '/volunteer');
  const payer = me.phoneVerified ? await memberPayer(me) : null;
  const where = payer ? { payerId: payer.payerId, merchantId: ctx.org.id } : null;
  const [apps, acts] = where
    ? await Promise.all([
        prisma.volunteerApplication.findMany({ where, include: { posting: { select: { title: true } }, shift: { select: { shiftDate: true, startTime: true, endTime: true } } }, orderBy: { createdAt: 'desc' }, take: 30 }),
        prisma.volunteerActivity.findMany({ where, orderBy: { activityDate: 'desc' }, take: 50 }),
      ])
    : [[], []];
  const total = acts.reduce((a, r) => a + r.minutes, 0);
  return (
    <DonorShell org={ctx.shellOrg} viewer={me} active="my" color={ctx.color} backgroundUrl={ctx.backgroundUrl}>
      <div className="space-y-4 px-4 pt-6 text-[16px] sm:px-7">
        <MemberMyNav base={base} active="volunteer" color={ctx.color} />
        <h1 className="text-[22px] font-black text-ink-900">{ctx.org.displayName} 자원봉사</h1>
        {!me.phoneVerified ? (
          <NeedPhoneNotice base={base} />
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 rounded-[24px] border border-ink-100 bg-white p-5">
              <div>
                <p className="text-[22px] font-black tabular-nums text-ink-900">{(total / 60).toFixed(1)}시간</p>
                <p className="text-[13px] text-ink-500">이 기관이 기록한 활동 합계입니다. 공식 실적은 1365 자원봉사포털 기준입니다.</p>
              </div>
              <Link href={`${base}/my/volunteer/apply`} className="shrink-0 rounded-2xl px-4 py-3 text-[15px] font-extrabold text-white" style={{ backgroundColor: ctx.color }}>봉사 신청</Link>
            </div>
            {apps.length === 0 ? (
              <div className="rounded-[24px] border border-ink-100 bg-white p-5 text-[16px] leading-relaxed text-ink-700">아직 이 기관에 신청한 자원봉사가 없습니다.</div>
            ) : (
              apps.map((a) => (
                <div key={a.id} className="rounded-[24px] border border-ink-100 bg-white p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[16px] font-black text-ink-900">
                        {a.posting ? a.posting.title : '자원봉사 신청'}
                        <Badge tone={a.status === 'APPROVED' ? 'success' : a.status === 'RECEIVED' ? 'warning' : 'neutral'} className="ml-1.5">{VOLUNTEER_STATUS_LABEL[a.status]}</Badge>
                      </p>
                      {a.shift ? <p className="text-[14px] font-semibold text-ink-700">{shiftWhenLabel(a.shift)}</p> : null}
                      <p className="text-[13px] text-ink-400">
                        {formatKst(a.createdAt, false)} 신청
                        {a.agreementDocId ? <> · <Link href={`${base}/my/agreements/${a.agreementDocId}`} className="font-bold underline" style={{ color: ctx.color }}>신청서</Link></> : null}
                      </p>
                    </div>
                    {a.status === 'RECEIVED' || a.status === 'APPROVED' ? (
                      <SelfServiceForm action={memberVolunteerWithdrawAction} code={ctx.org.code} submitLabel="신청 철회" size="sm" variant="ghost" confirmMessage="자원봉사 신청을 철회할까요?">
                        <input type="hidden" name="id" value={a.id} />
                      </SelfServiceForm>
                    ) : null}
                  </div>
                  {a.assignment ? (
                    <p className="mt-3 rounded-xl bg-[#eef5ed] px-3 py-2 text-[15px] text-ink-800"><b>배정 안내</b> {a.assignment}</p>
                  ) : a.status === 'RECEIVED' ? (
                    <p className="mt-3 text-[15px] text-ink-500">기관이 확인한 뒤 활동 일정을 안내해 드립니다.</p>
                  ) : null}
                </div>
              ))
            )}
            {acts.length ? (
              <div className="rounded-[24px] border border-ink-100 bg-white p-5">
                <h2 className="text-[17px] font-black text-ink-900">활동 기록</h2>
                <ul className="mt-2 divide-y divide-ink-100 text-[15px]">
                  {acts.map((r) => (
                    <li key={r.id} className="flex justify-between gap-3 py-2.5"><span>{r.activityDate.toISOString().slice(0, 10)} · {r.title}</span><span className="shrink-0 font-semibold tabular-nums">{(r.minutes / 60).toFixed(1)}시간</span></li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </div>
    </DonorShell>
  );
}
