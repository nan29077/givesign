import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { env } from '@/lib/env';

/**
 * Prisma 싱글턴 (Prisma 7 driver adapter 방식).
 * 운영(AWS)에서는 RDS Proxy 또는 PgBouncer 를 경유하고,
 * 마이그레이션은 DIRECT_DATABASE_URL 로 수행한다.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/** 양의 정수 환경변수. 비었거나 잘못 적었으면 기본값(2026-12-17 점검 F-7: `DB_POOL_MAX=""` 가 풀 크기 0 이 되던 것). */
function positiveIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function createClient() {
  const adapter = new PrismaPg({
    connectionString: env.databaseUrl,
    // 서버리스/다중 인스턴스 환경에서는 RDS Proxy 를 함께 사용한다.
    max: positiveIntEnv('DB_POOL_MAX', 10),
    // DB 가 떠 있지 않을 때 요청이 무한 대기하지 않도록 짧게 끊는다.
    // (연결 실패는 화면에 안내로 표시된다)
    connectionTimeoutMillis: positiveIntEnv('DB_CONNECT_TIMEOUT_MS', 5000),
  });
  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;

/**
 * 후원자 단위 직렬화용 advisory lock.
 * 동일 후원자의 동시 결제 요청을 트랜잭션 내에서 직렬화한다.
 */
export async function withAdvisoryLock<T>(
  tx: { $executeRawUnsafe: (q: string, ...v: unknown[]) => Promise<unknown> },
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', key);
  return fn();
}
