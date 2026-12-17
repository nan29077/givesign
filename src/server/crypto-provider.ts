import { env } from '@/lib/env';
import nodeCrypto from 'node:crypto';
import { localCryptoProvider, setCryptoProvider, type CryptoProvider } from '@/lib/crypto';

/**
 * 암호화 provider 주입 지점.
 *
 * `src/lib/crypto.ts` 는 provider 를 "주입받는" 쪽이고, 어떤 구현을 쓸지는 여기서 정한다.
 * 부팅 훅(src/instrumentation.ts)에서 1회 호출한다.
 *
 * 절대 원칙
 *  - 실제 키가 없는 provider 를 임의로 성공 처리하지 않는다.
 *    설정이 틀리거나 KMS 가 키를 풀지 못하면 기동을 중단시킨다. (조용히 local 로 내려가면
 *    운영 데이터가 KMS 가 아닌 로컬 키로 암호화되어 되돌릴 수 없다)
 *  - local provider 는 crypto.ts 의 기본 구현이므로 주입하지 않는다.
 */

/**
 * AWS KMS 봉투암호화 provider (2026-12-17 점검 F-10 — 예전에는 미구현 예외라 운영 부팅이 불가능했다).
 *
 * 방식: KMS 로 감싼 데이터키(DEK)를 부팅 때 한 번 풀어 메모리에만 두고, 레코드는 그 키로 AES-256-GCM 암호화한다.
 *  - crypto.ts 의 encrypt/decrypt 는 동기 함수라(호출부 수백 곳) 레코드마다 KMS 를 부를 수 없다. KMS 는 부팅 때만 부른다.
 *  - 감싼 데이터키는 환경변수 `CRYPTO_KMS_DATA_KEYS="<키ID>=<CiphertextBlob base64>,..."` 로 받는다(평문 키는 어디에도 남기지 않는다).
 *    새로 암호화할 때는 `CRYPTO_KMS_ACTIVE_KEY_ID` 의 키를 쓴다. 키를 바꿀 때는 새 키를 추가하고 활성 ID 만 옮긴다
 *    (옛 키는 목록에 남겨 옛 암호문을 계속 읽는다).
 *  - 감싼 데이터키 만들기: `npx tsx tools/kms-data-key.ts <키ID>` (AWS_KMS_KEY_ID 로 GenerateDataKey AES_256).
 *  - 암호화 문맥(EncryptionContext) `{ app: 'givesign', purpose: 'field-encryption', keyId }` 로 감싸고 푼다.
 *  - 암호문 형식: `v1:kms:<키ID>:<iv>:<tag>:<ct>`. 로컬 암호문(`v1:local:...`)은 CRYPTO_MASTER_KEY 가 있을 때만 읽는다(전환기).
 *  - 자격 증명은 AWS SDK 기본 체인(ECS 작업 역할·EC2 역할·환경변수). IAM 권한: kms:Decrypt(부팅), kms:GenerateDataKey(키 만들 때).
 */
export const KMS_ENCRYPTION_CONTEXT_APP = 'givesign';

export interface KmsKeyConfig {
  keys: Array<{ id: string; wrapped: string }>;
  activeId: string;
}

const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function parseKmsKeyConfig(raw = process.env.CRYPTO_KMS_DATA_KEYS ?? '', active = process.env.CRYPTO_KMS_ACTIVE_KEY_ID ?? ''): { ok: true; config: KmsKeyConfig } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const keys: KmsKeyConfig['keys'] = [];
  for (const part of raw.split(',').map((v) => v.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    const id = eq > 0 ? part.slice(0, eq).trim() : '';
    const wrapped = eq > 0 ? part.slice(eq + 1).trim() : '';
    if (!KEY_ID_RE.test(id) || !wrapped) {
      problems.push('CRYPTO_KMS_DATA_KEYS 형식이 올바르지 않습니다(키ID=감싼키base64, 콤마 구분).');
      continue;
    }
    if (keys.some((k) => k.id === id)) problems.push(`CRYPTO_KMS_DATA_KEYS 에 키 ID "${id}" 가 두 번 있습니다.`);
    keys.push({ id, wrapped });
  }
  if (keys.length === 0) problems.push('CRYPTO_KMS_DATA_KEYS 가 비어 있습니다. (npx tsx tools/kms-data-key.ts 로 만든 감싼 데이터키)');
  const activeId = active.trim();
  if (!activeId) problems.push('CRYPTO_KMS_ACTIVE_KEY_ID 가 비어 있습니다.');
  else if (keys.length > 0 && !keys.some((k) => k.id === activeId)) problems.push(`CRYPTO_KMS_ACTIVE_KEY_ID(${activeId}) 가 CRYPTO_KMS_DATA_KEYS 에 없습니다.`);
  return problems.length ? { ok: false, problems } : { ok: true, config: { keys, activeId } };
}

/** 감싼 데이터키를 푸는 함수(테스트는 가짜를 넣는다). */
export type KmsUnwrap = (input: { keyId: string; wrapped: Buffer }) => Promise<Buffer>;

export function kmsEncryptionContext(keyId: string): Record<string, string> {
  return { app: KMS_ENCRYPTION_CONTEXT_APP, purpose: 'field-encryption', keyId };
}

async function awsKmsUnwrap({ keyId, wrapped }: { keyId: string; wrapped: Buffer }): Promise<Buffer> {
  const { KMSClient, DecryptCommand } = await import('@aws-sdk/client-kms');
  const client = new KMSClient({ region: env.crypto.awsRegion });
  const out = await client.send(
    new DecryptCommand({
      CiphertextBlob: wrapped,
      // 지정한 KMS 키로 감싼 것만 푼다(다른 키로 감싼 값을 섞어 넣는 사고 방지).
      KeyId: env.crypto.kmsKeyId || undefined,
      EncryptionContext: kmsEncryptionContext(keyId),
    }),
  );
  if (!out.Plaintext) throw new Error(`KMS 가 데이터키(${keyId})를 돌려주지 않았습니다.`);
  return Buffer.from(out.Plaintext);
}

const ALGO = 'aes-256-gcm';

/** 풀린 데이터키로 동작하는 동기 provider. */
export function kmsProviderFromKeys(keys: Map<string, Buffer>, activeId: string, localFallback: CryptoProvider | null): CryptoProvider {
  const active = keys.get(activeId);
  if (!active || active.length !== 32) throw new Error(`활성 데이터키(${activeId})가 32바이트가 아닙니다.`);
  return {
    encrypt(plain: string): string {
      const iv = nodeCrypto.randomBytes(12);
      const cipher = nodeCrypto.createCipheriv(ALGO, active, iv);
      const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return ['v1', 'kms', activeId, iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
    },
    decrypt(payload: string): string {
      const parts = payload.split(':');
      if (parts[0] === 'v1' && parts[1] === 'local') {
        if (!localFallback) throw new Error('로컬 암호문을 읽으려면 CRYPTO_MASTER_KEY 가 필요합니다(전환기).');
        return localFallback.decrypt(payload);
      }
      const [version, kind, id, ivB64, tagB64, ctB64] = parts;
      if (version !== 'v1' || kind !== 'kms' || !id) throw new Error('지원하지 않는 암호문 형식입니다.');
      const key = keys.get(id);
      if (!key) throw new Error(`데이터키 ${id} 가 설정에 없습니다(CRYPTO_KMS_DATA_KEYS).`);
      const decipher = nodeCrypto.createDecipheriv(ALGO, key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
    },
  };
}

export async function createKmsProvider(unwrap: KmsUnwrap = awsKmsUnwrap): Promise<CryptoProvider> {
  const parsed = parseKmsKeyConfig();
  if (!parsed.ok) throw new Error(`[crypto] KMS 설정 오류\n- ${parsed.problems.join('\n- ')}`);
  const keys = new Map<string, Buffer>();
  for (const k of parsed.config.keys) {
    const plain = await unwrap({ keyId: k.id, wrapped: Buffer.from(k.wrapped, 'base64') });
    if (plain.length !== 32) throw new Error(`데이터키 ${k.id} 가 AES-256(32바이트)이 아닙니다.`);
    keys.set(k.id, plain);
  }
  return kmsProviderFromKeys(keys, parsed.config.activeId, env.crypto.masterKey ? localCryptoProvider : null);
}

export async function installCryptoProvider(): Promise<void> {
  switch (env.crypto.provider) {
    case 'local':
      // crypto.ts 의 기본 구현(로컬 AES-256-GCM)을 그대로 사용한다.
      return;
    case 'aws-kms':
      setCryptoProvider(await createKmsProvider());
      return;
    default:
      throw new Error(`[crypto] 알 수 없는 CRYPTO_PROVIDER 값입니다: ${env.crypto.provider}`);
  }
}
