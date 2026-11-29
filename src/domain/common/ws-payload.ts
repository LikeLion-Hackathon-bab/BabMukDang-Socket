import type { Socket } from 'socket.io';

/**
 * 소켓 이벤트 입력 검사.
 * 전역 ValidationPipe 는 HTTP 에만 걸리고 게이트웨이에는 걸리지 않는다
 * (@nestjs/websockets 가 전역 설정 없이 PipesContextCreator 를 만든다).
 * 그래서 화면 계약을 바꾸지 않는 선에서 꼭 필요한 값만 여기서 직접 본다.
 */

/** 채팅 한 개의 최대 글자 수 */
export const CHAT_TEXT_MAX = 1000;
/** 날짜 선택 최대 개수(달력에 상한이 없어 1년으로 둔다) */
export const PICK_DATES_MAX = 366;
/** 시간 구간 최대 개수(30분 단위 하루) */
export const PICK_TIMES_MAX = 48;
/** 날짜·시간 값 하나의 최대 길이 */
const PICK_VALUE_MAX = 32;
/** 소켓 메시지 하나의 최대 크기(바이트). socket.io 기본값은 1MB */
export const WS_MAX_BUFFER = 64 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;

/** 다듬은 채팅 글. 보낼 수 없으면 거절 이유 */
export function parseChatText(
  payload: unknown,
): { ok: true; text: string } | { ok: false; message: string } {
  const raw = isRecord(payload) ? payload.text : undefined;
  if (typeof raw !== 'string' || !raw.trim())
    return { ok: false, message: '보낼 메시지를 입력해 주세요.' };
  const text = raw.trim();
  if (text.length > CHAT_TEXT_MAX)
    return {
      ok: false,
      message: `메시지는 ${CHAT_TEXT_MAX}자까지 보낼 수 있어요.`,
    };
  return { ok: true, text };
}

/** 준비 상태. 불리언이 아니면 undefined */
export function parseReady(payload: unknown): boolean | undefined {
  const v = isRecord(payload) ? payload.isReady : undefined;
  return typeof v === 'boolean' ? v : undefined;
}

/** 문자열 배열(날짜·시간 선택). 모양이 틀리면 undefined */
export function parseStringList(
  payload: unknown,
  key: 'dates' | 'times',
  max: number,
): string[] | undefined {
  const v = isRecord(payload) ? payload[key] : undefined;
  if (!Array.isArray(v) || v.length > max) return undefined;
  if (
    !v.every(
      (s) =>
        typeof s === 'string' && s.length > 0 && s.length <= PICK_VALUE_MAX,
    )
  )
    return undefined;
  return v as string[];
}

/** 잘못된 입력을 보낸 사람에게만 알린다. 모양은 다른 action-rejected 와 같다 */
export function rejectInvalid(
  client: Socket,
  event: string,
  message = '요청 형식이 올바르지 않아요.',
) {
  client.emit('action-rejected', { reason: 'invalid-payload', event, message });
}
