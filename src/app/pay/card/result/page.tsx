import type { Metadata } from 'next';
import { CircleCheck, CircleX, Clock } from 'lucide-react';
import { Card } from '@/components/ui';

/**
 * 카드 일시후원 결제 결과 안내(2026-12-17 점검 F-6). 복귀 지점(/api/payments/card/return)이 처리 결과 코드만 넘긴다.
 * 결제 건 번호·금액·카드 정보는 주소에 없다. 결과를 바꾸는 일은 하지 않는다(새로고침해도 안전).
 */
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '카드 후원 결과', robots: { index: false, follow: false } };

type Tone = 'ok' | 'wait' | 'fail';
const RESULTS: Record<string, { tone: Tone; title: string; body: string }> = {
  OK: { tone: 'ok', title: '후원이 완료되었습니다', body: '감사합니다. 후원 내역은 문자로도 안내됩니다.' },
  DUPLICATE: { tone: 'ok', title: '이미 처리된 결제입니다', body: '결제는 한 번만 이루어집니다.' },
  CANCELED: { tone: 'fail', title: '카드 결제를 취소했습니다', body: '결제는 진행되지 않았습니다.' },
  EXPIRED: { tone: 'fail', title: '결제 시간이 지났습니다', body: '결제는 진행되지 않았습니다. 다시 후원해 주세요.' },
  PAYMENT_FAILED: { tone: 'wait', title: '결제 결과를 확인하고 있습니다', body: '카드사 승인 결과를 확인하는 중이거나 승인이 거절되었습니다. 결과는 문자로 안내됩니다.' },
  INVALID_STATE: { tone: 'fail', title: '진행할 수 없는 결제입니다', body: '이미 끝났거나 취소된 결제입니다.' },
  NOT_FOUND: { tone: 'fail', title: '결제 정보를 찾을 수 없습니다', body: '결제는 진행되지 않았습니다.' },
  BAD_SIGNATURE: { tone: 'fail', title: '결제 정보를 확인할 수 없습니다', body: '결제는 진행되지 않았습니다.' },
  MOCK_RETURN: { tone: 'fail', title: '모의 결제창입니다', body: '모의 결제는 모의 결제창 화면에서 끝납니다.' },
};
const FALLBACK = { tone: 'wait' as Tone, title: '결제 결과를 확인하고 있습니다', body: '결과는 문자로 안내됩니다.' };

export default async function CardResultPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const code = typeof sp.code === 'string' ? sp.code : '';
  const r = RESULTS[code] ?? FALLBACK;
  const Icon = r.tone === 'ok' ? CircleCheck : r.tone === 'wait' ? Clock : CircleX;
  const color = r.tone === 'ok' ? 'text-success-500' : r.tone === 'wait' ? 'text-warning-500' : 'text-danger-500';
  return (
    <main className="app-column px-4 py-10">
      <Card>
        <div className="flex items-center gap-2">
          <Icon size={20} strokeWidth={1.7} className={color} aria-hidden />
          <h1 className="text-[16px] font-bold text-ink-900">{r.title}</h1>
        </div>
        <p className="mt-2 text-[15px] text-ink-600">{r.body}</p>
      </Card>
    </main>
  );
}
