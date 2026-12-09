import { Checkbox, Field, Input, Select, Textarea } from '@/components/ui';
import { VOLUNTEER_DAYS, VOLUNTEER_INTERESTS, VOLUNTEER_SLOTS } from '@/server/services/volunteers';
import { dayLabel, slotLabel } from '@/server/services/agreements';
import type { getPublicPosting } from '@/server/services/volunteer-postings';
import { shiftWhenLabel } from '@/lib/volunteer-schedule';
import { MarketingConsentField } from '@/components/public/marketing-consent-field';

type PublicPosting = NonNullable<Awaited<ReturnType<typeof getPublicPosting>>>;

/**
 * 자원봉사 신청서 입력칸. 통합 후원자(/my/volunteer/apply)와 기관 후원 회원(/donate/[코드]/my/volunteer/apply)이 같이 쓴다.
 * 폼(액션·기관 지정)은 각 화면이 감싼다. 정원·기간은 제출 때 서버가 다시 확인한다.
 */
export function VolunteerApplyFields({
  merchant,
  posting,
  pickedShift,
  appliedShiftIds,
  defaultInterests,
  defaultDays,
  profile,
  terms,
}: {
  merchant: { displayName: string };
  posting: PublicPosting | null;
  pickedShift: PublicPosting['shifts'][number] | null;
  appliedShiftIds: Set<string | null>;
  defaultInterests: Set<string>;
  defaultDays: Set<string>;
  profile: { timeSlot: string | null; experience: string | null; emergencyName: string | null } | null;
  terms: { title: string; content: string } | null;
}) {
  return (
    <>
          {posting ? <input type="hidden" name="postingId" value={posting.id} /> : null}
          {posting && posting.shifts.length ? (
            <Field label="참여할 회차" required hint="정원이 찬 회차는 고를 수 없습니다. 담당자가 승인하면 일정이 문자로 안내됩니다.">
              <div className="grid gap-2">
                {posting.shifts.map((s) => {
                  const left = Math.max(0, s.capacity - s.appliedCount);
                  const mine = appliedShiftIds.has(s.id);
                  const disabled = left === 0 || mine;
                  return (
                    <label key={s.id} className={`flex items-center justify-between rounded-xl border px-3 py-2.5 text-[13.5px] font-bold ${disabled ? 'border-ink-100 text-ink-300' : 'cursor-pointer border-ink-200 has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50'}`}>
                      <span><input type="radio" name="shiftId" value={s.id} defaultChecked={!disabled && s.id === pickedShift?.id} disabled={disabled} className="mr-2" />{shiftWhenLabel(s)}</span>
                      <span className="text-[12px] font-semibold">{mine ? '신청함' : left === 0 ? '마감' : `남은 자리 ${left}`}</span>
                    </label>
                  );
                })}
              </div>
            </Field>
          ) : null}
          <Field label="활동 분야 (여러 개 선택)" required>
            <div className="flex flex-wrap gap-2">
              {VOLUNTEER_INTERESTS.map((i) => (
                <label key={i} className="cursor-pointer rounded-xl border border-ink-200 px-3 py-2 text-[13px] font-bold has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50">
                  <input type="checkbox" name="interests" value={i} defaultChecked={defaultInterests.has(i)} className="sr-only" />{i}
                </label>
              ))}
            </div>
          </Field>
          <Field label="가능한 요일" required>
            <div className="flex flex-wrap gap-2">
              {VOLUNTEER_DAYS.map((d) => (
                <label key={d} className="cursor-pointer rounded-xl border border-ink-200 px-3 py-2 text-[13px] font-bold has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50">
                  <input type="checkbox" name="days" value={d} defaultChecked={defaultDays.has(d)} className="sr-only" />{dayLabel(d)}
                </label>
              ))}
            </div>
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="시간대">
              <Select name="timeSlot" defaultValue={profile?.timeSlot ?? 'WEEKEND'}>{VOLUNTEER_SLOTS.map((s) => <option key={s} value={s}>{slotLabel(s)}</option>)}</Select>
            </Field>
            <Field label="희망 활동 (선택)"><Input name="wish" maxLength={100} placeholder="예: 어르신 말벗" /></Field>
          </div>
          <Field label="봉사 경력 (선택)"><Textarea name="experience" rows={2} maxLength={300} defaultValue={profile?.experience ?? ''} /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="비상연락처 이름 (선택)"><Input name="emergencyName" maxLength={20} defaultValue={profile?.emergencyName ?? ''} /></Field>
            <Field label="비상연락처 휴대폰 (선택)" hint="암호화해 저장하며 기관에는 마스킹 번호만 보입니다."><Input name="emergencyPhone" inputMode="tel" placeholder="010-0000-0000" /></Field>
          </div>
          <Field label="기관에 남길 말 (선택)"><Textarea name="message" rows={2} maxLength={300} /></Field>
          <Checkbox name="safetyPledge" label="안전 수칙을 지키고 담당자 안내에 따라 활동하겠습니다. (필수)" />
          <Checkbox name="agree" label={`${terms?.title ?? '자원봉사 개인정보 수집·이용 동의'} (필수)`} description="신청 내용은 신청서로 보관되며 마이페이지에서 열람할 수 있습니다." />
          {terms ? <details className="rounded-xl bg-ink-50 p-3 text-[12px] leading-relaxed text-ink-600"><summary className="cursor-pointer font-bold">동의 내용 보기</summary><p className="mt-2 whitespace-pre-line">{terms.content}</p></details> : null}
          <MarketingConsentField merchantName={merchant.displayName} tail="신청할 수 있습니다" className="mt-4" />
    </>
  );
}
