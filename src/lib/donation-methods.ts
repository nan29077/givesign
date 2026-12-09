/**
 * 후원방식(수수료율을 따로 정할 수 있는 단위, 2026-12-09).
 *
 * 결제 건의 채널(`charge.channel`)과 같은 값이다. 카드 결제는 계좌 결제와 수수료 표가 달라
 * `card_fee_policy` 를 쓰므로 여기에 넣지 않는다(관리자 화면에서는 함께 보여 준다).
 */
export const DONATION_METHODS = ['MO', 'WEB', 'RECURRING'] as const;
export type DonationMethod = (typeof DONATION_METHODS)[number];

export const DONATION_METHOD_LABEL: Record<DonationMethod, string> = {
  MO: '문자 후원',
  WEB: '웹 후원',
  RECURRING: '정기후원',
};

/** 결제 건 채널 → 수수료 후원방식. 모르는 값은 null(기본 정책). */
export function donationMethodOf(channel: string | null | undefined): DonationMethod | null {
  return (DONATION_METHODS as readonly string[]).includes(channel ?? '') ? (channel as DonationMethod) : null;
}

/** 표시용 이름. 비어 있으면 "전체(기본)". */
export function donationMethodLabel(method: string | null | undefined): string {
  const m = donationMethodOf(method);
  return m ? DONATION_METHOD_LABEL[m] : '전체(기본)';
}
