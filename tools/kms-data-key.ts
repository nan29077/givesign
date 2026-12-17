/**
 * KMS 로 감싼 데이터키 만들기 (2026-12-17 점검 F-10).
 *
 *   AWS_REGION=ap-northeast-2 AWS_KMS_KEY_ID=<KMS 키 ARN 또는 별칭> npx tsx tools/kms-data-key.ts k2026
 *
 * 출력된 한 줄을 CRYPTO_KMS_DATA_KEYS 에 덧붙이고(콤마 구분), 새 키로 암호화하려면 CRYPTO_KMS_ACTIVE_KEY_ID 를 그 ID 로 바꾼다.
 * 평문 데이터키는 출력하지 않는다(KMS 가 돌려준 평문은 바로 버린다). 필요한 IAM 권한: kms:GenerateDataKey.
 */
import 'dotenv/config';
import { KMSClient, GenerateDataKeyCommand } from '@aws-sdk/client-kms';

async function main() {
  const keyId = (process.argv[2] ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId)) {
    console.error('사용법: npx tsx tools/kms-data-key.ts <키ID(영문·숫자·_-, 32자 이하)>');
    process.exit(1);
  }
  const kmsKeyId = process.env.AWS_KMS_KEY_ID;
  if (!kmsKeyId) {
    console.error('AWS_KMS_KEY_ID 가 비어 있습니다.');
    process.exit(1);
  }
  const client = new KMSClient({ region: process.env.AWS_REGION || 'ap-northeast-2' });
  const out = await client.send(
    new GenerateDataKeyCommand({
      KeyId: kmsKeyId,
      KeySpec: 'AES_256',
      // src/server/crypto-provider.ts kmsEncryptionContext 와 같아야 한다.
      EncryptionContext: { app: 'givesign', purpose: 'field-encryption', keyId },
    }),
  );
  if (!out.CiphertextBlob) throw new Error('KMS 가 감싼 데이터키를 돌려주지 않았습니다.');
  out.Plaintext?.fill(0);
  console.log(`${keyId}=${Buffer.from(out.CiphertextBlob).toString('base64')}`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
