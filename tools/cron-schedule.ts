/**
 * 배치 등록 안내 출력 (2026-11-13 점검 A-H1, 2026-11-27 점검 L-5 로 AWS 형식 정정).
 *
 *   npx tsx tools/cron-schedule.ts            # 표
 *   npx tsx tools/cron-schedule.ts --aws      # EventBridge 규칙 + API 목적지 등록 명령 초안
 *
 * 원천은 src/server/cron-registry.ts 한 곳이다. 주기를 바꾸면 이 출력으로 다시 등록한다.
 * AWS 에서는 서버의 CRON_RUNNER=external 로 내장 실행기를 끄고 이 명령으로 등록한다.
 * PC 운영은 아무것도 등록하지 않아도 된다(CRON_RUNNER=internal 기본 — 서버가 같은 주기로 부른다).
 *
 * AWS 구성(초안 — 실제 계정에서 등록해 확인한 것은 아니다):
 *  - EventBridge Scheduler 는 API 목적지를 바로 대상으로 쓸 수 없어, EventBridge "규칙(rule)" 의 일정식 + API 목적지 대상으로 만든다.
 *  - 연결(connection) 1개: API 키 인증, 헤더 Authorization = "Bearer ${CRON_SECRET}".
 *  - API 목적지 1개: 주소 https://<서비스 주소>/api/cron/*  (GET) — 끝의 * 를 대상마다 PathParameterValues 로 채운다.
 *  - 규칙 일정식의 cron() 은 UTC 기준이고, 등록부 eventBridge 값이 이미 UTC 로 적혀 있다.
 *  - 15초 주기(emma-mo)는 규칙 최소 주기가 1분이라 그대로는 안 된다 — EMMA 를 켤 때 서버 내장 실행기(internal)를 쓰거나 별도 방식이 필요하다.
 */
import { CRON_JOBS } from '../src/server/cron-registry';

const aws = process.argv.includes('--aws');
if (!aws) {
  console.log('이름\t주기(KST)\tEventBridge 식(UTC)\t경로');
  for (const j of CRON_JOBS) console.log(`${j.name}\t${j.schedule}\t${j.eventBridge}\t${j.path}`);
} else {
  console.log('# 0) 준비(한 번): 연결·API 목적지·역할을 만들고 아래 값을 채운다');
  console.log('#   aws events create-connection --name givesign-cron --authorization-type API_KEY \\');
  console.log('#     --auth-parameters \'{"ApiKeyAuthParameters":{"ApiKeyName":"Authorization","ApiKeyValue":"Bearer <CRON_SECRET>"}}\'');
  console.log('#   aws events create-api-destination --name givesign-cron --connection-arn <CONNECTION_ARN> \\');
  console.log('#     --invocation-endpoint "https://<서비스 주소>/api/cron/*" --http-method GET --invocation-rate-limit-per-second 5');
  console.log('API_DEST_ARN="<API_DESTINATION_ARN>"; ROLE_ARN="<EVENTBRIDGE_INVOKE_ROLE_ARN>"');
  for (const j of CRON_JOBS) {
    const slug = j.path.replace(/^\/api\/cron\//, '');
    if (!/^(rate|cron)\(/.test(j.eventBridge) || j.eventBridge.includes('×')) {
      console.log(`# ${j.name}: ${j.eventBridge} — 규칙 최소 주기(1분)보다 짧아 등록하지 않음(위 주석 참고)`);
      continue;
    }
    console.log(`aws events put-rule --name givesign-${j.name} --schedule-expression "${j.eventBridge}" --state ENABLED`);
    console.log(
      `aws events put-targets --rule givesign-${j.name} --targets ` +
        `'[{"Id":"1","Arn":"'"$API_DEST_ARN"'","RoleArn":"'"$ROLE_ARN"'","HttpParameters":{"PathParameterValues":["${slug}"]}}]'`,
    );
  }
}
