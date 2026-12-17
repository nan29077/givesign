import type { Metadata } from 'next';
import Link from 'next/link';
import { Card } from '@/components/ui';
import { safeReturnPath } from '@/server/services/identity';

/**
 * 본인인증 결과 안내 화면(2026-11-13 5차 L1 · 2026-12-17 점검 F-5).
 *
 * 공급자 결과는 서버 복귀 지점(/api/identity/return)이 받아 처리하고, 성공하면 원래 화면으로 바로 보낸다.
 * 이 화면은 실패·잘못된 요청일 때만 안내한다. 공급자 파라미터를 해석하지 않는다(지어낸 규격 금지).
 */
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '본인인증 결과', robots: { index: false, follow: false } };

const MESSAGES: Record<string, { title: string; body: string }> = {
  fail: { title: '본인인증이 완료되지 않았습니다', body: '인증이 취소되었거나 시간이 지났습니다. 처음 화면에서 다시 시도해 주세요.' },
  invalid: { title: '본인인증 요청을 확인할 수 없습니다', body: '인증 요청 정보가 없습니다. 처음 화면에서 다시 시도해 주세요.' },
  error: { title: '본인인증 결과를 받지 못했습니다', body: '본인인증 기관과의 연결에 문제가 있었습니다. 잠시 뒤 다시 시도해 주세요.' },
  mock: { title: '모의 본인인증 환경입니다', body: '모의 본인인증은 모의 인증 화면에서만 끝납니다.' },
};

export default async function IdentityReturnPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const status = typeof sp.status === 'string' ? sp.status : '';
  const back = typeof sp.back === 'string' ? safeReturnPath(sp.back) : null;
  const msg = MESSAGES[status] ?? { title: '본인인증 결과', body: '본인인증 결과는 처음 화면에서 확인할 수 있습니다.' };
  return (
    <main className="app-column px-4 py-10">
      <Card>
        <h1 className="text-[16px] font-bold text-ink-900">{msg.title}</h1>
        <p className="mt-2 text-[15px] text-ink-600">{msg.body}</p>
        {back && back !== '/' ? (
          <p className="mt-4">
            <Link href={back} className="text-[14px] font-semibold text-brand-600 underline">
              처음 화면으로 돌아가기
            </Link>
          </p>
        ) : null}
      </Card>
    </main>
  );
}
