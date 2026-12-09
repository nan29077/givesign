import type { Metadata } from 'next';
import Link from 'next/link';
import { prisma } from '@/server/db';
import { DonorShell } from '@/components/public/donor-shell';
import { Checkbox, Field, Input, Notice, Select, Textarea } from '@/components/ui';
import { MarketingConsentField } from '@/components/public/marketing-consent-field';
import { SelfServiceForm, StepUpPanel } from '@/components/self-service/self-service-forms';
import { memberRecurringCreateAction, memberRegisterStartAction } from '@/app/actions/member-flow';
import { memberPayer } from '@/server/services/donor-member-flow';
import { hasStepUp } from '@/server/services/self-service-stepup';
import { openCampaigns } from '@/server/services/fundraising';
import { currentTermsDoc } from '@/server/services/terms';
import { firstChargeDate, recurringAmountRange, recurringIsMock } from '@/server/services/recurring';
import { kstDateKey } from '@/lib/datetime';
import { formatNumber } from '@/lib/money';
import { MemberMyNav, NeedPhoneNotice, loadMemberSelf } from '../../_member';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '정기후원 신청', robots: { index: false } };

const PRESETS = [10000, 20000, 30000, 50000, 100000];

/**
 * 기관 후원 회원 — 정기후원 신청 (2026-12-09). 이 기관에만 신청한다.
 * 예전에는 통합 후원자 계정(/my/recurring/new)으로 다시 로그인해야 했다. 회원은 휴대폰 인증으로 이미 후원자와 이어져 있으므로
 * 회원 화면 안에서 끝낸다. 약정은 통합 화면과 같은 createRecurringDonation 으로 만든다(금액 범위·중복·약정서 규칙 그대로).
 * 순서: 휴대폰 인증 → 결제수단 등록 → 본인 확인(10분) → 신청.
 */
export default async function MemberNewRecurringPage({ params, searchParams }: { params: Promise<{ code: string }>; searchParams: Promise<{ campaign?: string }> }) {
  const { code } = await params;
  const sp = await searchParams;
  const { ctx, me, base } = await loadMemberSelf(code, '/recurring/new');
  const payer = me.phoneVerified ? await memberPayer(me) : null;
  const hasToken = payer ? (await prisma.paymentMethodToken.count({ where: { payerId: payer.payerId, status: 'ACTIVE' } })) > 0 : false;
  const ready = Boolean(payer?.registered && hasToken);
  const [campaigns, terms, existing, range, verified] = ready
    ? await Promise.all([
        openCampaigns(ctx.org.id),
        currentTermsDoc('RECURRING_DEBIT'),
        prisma.recurringDonation.findFirst({ where: { payerId: payer!.payerId, merchantId: ctx.org.id, status: { in: ['ACTIVE', 'PAUSED', 'SUSPENDED'] } }, select: { id: true } }),
        recurringAmountRange(ctx.org.id, payer!.payerId),
        hasStepUp({ kind: 'MEMBER', memberId: me.id }),
      ])
    : [[], null, null, null, false] as const;
  const defaultDay = Math.min(28, Number(kstDateKey().slice(8, 10)));

  return (
    <DonorShell org={ctx.shellOrg} viewer={me} active="my" color={ctx.color} backgroundUrl={ctx.backgroundUrl}>
      <div className="space-y-4 px-4 pt-6 text-[16px] sm:px-7">
        <MemberMyNav base={base} active="recurring" color={ctx.color} />
        <h1 className="text-[22px] font-black text-ink-900">{ctx.org.displayName} 정기후원 신청</h1>
        <p className="text-[15px] leading-relaxed text-ink-600">매월 정한 날짜에 등록한 결제수단에서 자동으로 후원됩니다. 언제든 쉬거나 해지할 수 있습니다.</p>
        {recurringIsMock() ? <Notice tone="neutral">현재 mock 결제사입니다. 실제 출금 없이 흐름만 재현됩니다.</Notice> : null}

        {!me.phoneVerified ? (
          <NeedPhoneNotice base={base} />
        ) : !ready ? (
          <div className="space-y-3 rounded-[24px] border border-ink-100 bg-white p-5">
            <p className="text-[17px] font-extrabold text-ink-900">먼저 결제수단을 등록해 주세요</p>
            <p className="text-[15px] leading-relaxed text-ink-600">
              정기후원은 본인 명의 계좌를 등록한 뒤에 신청할 수 있습니다. 인증한 번호({me.phoneMasked})로 등록을 진행합니다. 등록을 마치고 이 화면으로 돌아오면 신청서가 열립니다.
            </p>
            <SelfServiceForm action={memberRegisterStartAction} code={ctx.org.code} submitLabel="결제수단 등록하기" />
          </div>
        ) : existing ? (
          <div className="rounded-[24px] border border-ink-100 bg-white p-5 text-[16px] leading-relaxed text-ink-700">
            이미 이 기관에 정기후원이 등록되어 있습니다. 금액이나 출금일은{' '}
            <Link href={`${base}/my/recurring`} className="font-bold underline" style={{ color: ctx.color }}>정기후원 관리</Link>에서 바꿀 수 있습니다.
          </div>
        ) : (
          <>
            <StepUpPanel code={ctx.org.code} verified={verified} phoneMasked={me.phoneMasked} intent="create" />
            <div className="rounded-[24px] border border-ink-100 bg-white p-5">
              <SelfServiceForm action={memberRecurringCreateAction} code={ctx.org.code} submitLabel="정기후원 시작">
                <Field label="매월 후원 금액(원)" required hint={`${formatNumber(range!.min)}원 ~ ${formatNumber(range!.max)}원 (기관 설정과 이용 한도 기준)`}>
                  <div className="mb-2 flex flex-wrap gap-2">
                    {PRESETS.filter((p) => BigInt(p) >= range!.min && BigInt(p) <= range!.max).map((p) => (
                      <label key={p} className="cursor-pointer rounded-xl border border-ink-200 px-3 py-2 text-[15px] font-bold has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50">
                        <input type="radio" name="preset" value={p} className="sr-only" />
                        {formatNumber(p)}원
                      </label>
                    ))}
                  </div>
                  <Input name="amount" inputMode="numeric" placeholder="직접 입력 (위에서 고르면 비워 두세요)" />
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="출금일" required hint={`첫 출금 예정 ${firstChargeDate(defaultDay)}`}>
                    <Select name="dayOfMonth" defaultValue={String(defaultDay)}>
                      {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>매월 {d}일</option>)}
                    </Select>
                  </Field>
                  {campaigns.length ? (
                    <Field label="지정 캠페인(선택)">
                      <Select name="campaignId" defaultValue={sp.campaign && campaigns.some((c) => c.id === sp.campaign) ? sp.campaign : ''}>
                        <option value="">기관 일반 후원</option>
                        {campaigns.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
                      </Select>
                    </Field>
                  ) : null}
                </div>
                <Field label="응원 메시지(선택)"><Textarea name="message" rows={2} maxLength={80} placeholder="매달 작은 마음을 보탭니다" /></Field>
                <Checkbox name="anonymous" label="후원페이지에 익명으로 표시" />
                <div className="rounded-xl border border-ink-200 p-3">
                  <p className="text-[15px] font-bold text-ink-900">{terms?.title ?? '정기후원 자동 출금 동의'}</p>
                  <pre className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap text-[13px] leading-relaxed text-ink-500">{terms?.content ?? '동의 약관이 준비되지 않았습니다.'}</pre>
                  <Checkbox name="agree" required label="위 내용을 확인했고 매월 자동 출금에 동의합니다" />
                </div>
                <MarketingConsentField merchantName={ctx.org.displayName} className="mt-4" />
                {!verified ? <p className="text-[14px] font-semibold text-ink-500">위에서 본인 확인을 마친 뒤 신청할 수 있습니다.</p> : null}
              </SelfServiceForm>
            </div>
          </>
        )}
      </div>
    </DonorShell>
  );
}
