'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';

type RedirectingState = { ok: boolean; redirectTo?: string };

/**
 * 서버 액션이 redirectTo 를 돌려주면 잠시 뒤 그 화면으로 이동한다(결과 문구를 먼저 보여 주려는 것).
 *
 * 이동을 폼의 useEffect 에 걸어 두면 안 된다 — 액션이 revalidatePath 를 부르면 지금 화면이 같은 응답에서
 * 다시 그려지는데, 그 결과 폼이 사라지는 화면(보관 뒤 "보관됨" 표시, 신청 뒤 "이미 신청함" 등)에서는
 * 폼이 새 상태를 받기도 전에 언마운트되어 이동이 실행되지 않는다(2026-12-09 회원 신청, 2026-12-10 보관에서 확인).
 * 그래서 액션 응답을 받은 자리에서 바로 이동을 예약한다. 폼이 남아 있으면 문구가 보이고, 사라져도 이동은 된다.
 */
export function useRedirectingAction<S extends RedirectingState, P>(action: (prev: S, payload: P) => Promise<S>, delayMs: number) {
  const router = useRouter();
  return React.useCallback(
    async (prev: S, payload: P): Promise<S> => {
      const next = await action(prev, payload);
      if (next?.ok && next.redirectTo) {
        const to = next.redirectTo;
        // 기다리는 사이 사용자가 다른 화면으로 옮겼으면 끌어오지 않는다(2026-12-17 점검).
        const from = window.location.pathname;
        window.setTimeout(() => {
          if (window.location.pathname === from) router.push(to);
        }, delayMs);
      }
      return next;
    },
    [action, router, delayMs],
  );
}
