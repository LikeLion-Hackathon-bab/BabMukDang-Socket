import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Spring ↔ Socket 서버 간 키(X-Room-Key)를 방향별로 나눈다(RX-6).
 * - SPRING_TO_SOCKET_KEY: Spring 이 방 준비·나가기·사진 일괄 삭제를 부를 때 보내고, 여기 RoomKeyGuard 가 검사한다.
 * - SOCKET_TO_SPRING_KEY: 여기서 결과 저장을 부를 때 보내고, Spring 이 검사한다.
 * 새 값이 없으면 예전 ROOM_RESULT_KEY 를 대신 써서 Spring·Socket 코드 배포 순서와 상관없이 그대로 돈다.
 * 새 값을 넣을 때는 받는 쪽을 먼저 다시 띄운다(README 의 (1)~(4) 순서). 보내는 쪽은 새 값이 있으면 바로 그것만 보내기 때문이다.
 * 받는 쪽은 옮기는 동안 ROOM_RESULT_KEY 도 받는다. 두 서버에 새 값을 다 넣은 뒤 ROOM_RESULT_KEY 를 지우면 방향이 완전히 나뉜다.
 */
const filled = (v: string | undefined): v is string => !!v && v.trim() !== '';

/** 결과 저장 때 Spring 으로 보낼 키. 없으면 undefined. */
export function socketToSpringKey(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (filled(env.SOCKET_TO_SPRING_KEY)) return env.SOCKET_TO_SPRING_KEY;
  return filled(env.ROOM_RESULT_KEY) ? env.ROOM_RESULT_KEY : undefined;
}

/** Spring 이 보낸 키로 받을 수 있는 값들(SPRING_TO_SOCKET_KEY, 남아 있으면 ROOM_RESULT_KEY). */
export function springToSocketKeys(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return [env.SPRING_TO_SOCKET_KEY, env.ROOM_RESULT_KEY].filter(filled);
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * provided 가 후보 중 하나와 같은지. 값 대신 SHA-256 을 견줘 길이도 시간으로 드러나지 않게 하고,
 * 어느 후보가 맞았는지도 드러나지 않게 후보를 모두 본 뒤 답한다.
 */
export function keyMatches(
  provided: string | undefined,
  accepted: string[],
): boolean {
  if (!provided) return false;
  const got = sha256(provided);
  let ok = false;
  for (const key of accepted) ok = timingSafeEqual(got, sha256(key)) || ok;
  return ok;
}
