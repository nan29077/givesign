-- 후원방식별 수수료율 (2026-12-09)
-- donation_method 가 비어 있으면 모든 후원방식의 기본 정책, 값이 있으면 그 방식(MO·WEB·RECURRING)에만 적용한다.
ALTER TABLE "fee_policy" ADD COLUMN "donation_method" TEXT;

CREATE INDEX "fee_policy_donation_method_effective_from_idx" ON "fee_policy"("donation_method", "effective_from");
