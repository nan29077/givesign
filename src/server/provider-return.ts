import { env } from '@/lib/env';
import { readTextWithLimit } from '@/server/request-guard';

/**
 * 외부 공급자 결제창·인증창의 "브라우저 복귀" 공용 도우미 (2026-12-17 점검 F-1·F-5·F-6).
 *
 * 공급자는 결과를 GET 쿼리로 붙이기도 하고 POST 폼(또는 JSON)으로 보내기도 한다. 규격서를 받기 전이라
 * 어느 쪽인지 모르므로 둘 다 받아 한 객체로 합친다. 같은 이름이면 본문 값이 이긴다(공급자 값).
 * 값의 의미 해석은 하지 않는다 — 어댑터가 자기 규격대로 해석한다.
 */
const MAX_BODY_BYTES = 32 * 1024;
const MAX_KEYS = 100;
const MAX_VALUE_LEN = 4000;

export async function readProviderReturnParams(req: Request): Promise<Record<string, string> | null> {
  const out: Record<string, string> = {};
  const put = (k: string, v: unknown) => {
    if (Object.keys(out).length >= MAX_KEYS && !(k in out)) return;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return;
    const s = String(v);
    if (k.length > 100 || s.length > MAX_VALUE_LEN) return;
    out[k] = s;
  };
  for (const [k, v] of new URL(req.url).searchParams) put(k, v);
  if (req.method === 'POST') {
    const body = await readTextWithLimit(req, MAX_BODY_BYTES);
    if (!body.ok) return null;
    const text = body.text.trim();
    const type = (req.headers.get('content-type') ?? '').toLowerCase();
    if (text) {
      if (type.includes('application/json') || text.startsWith('{')) {
        try {
          const obj = JSON.parse(text) as unknown;
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) for (const [k, v] of Object.entries(obj)) put(k, v);
        } catch {
          return null;
        }
      } else {
        for (const [k, v] of new URLSearchParams(text)) put(k, v);
      }
    }
  }
  return out;
}

/** 우리 서비스 안의 경로로만 보낸다(외부 주소로 튀지 않게). */
export function internalRedirectUrl(path: string): URL {
  const safe = path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') ? path : '/';
  return new URL(safe, env.baseUrl);
}
