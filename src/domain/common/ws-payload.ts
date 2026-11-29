import type { Socket } from 'socket.io';

/**
 * 소켓 이벤트 입력 검사.
 * Nest 전역 ValidationPipe 는 게이트웨이에 걸리지 않아 DTO 검사가 동작하지 않는다.
 * 숫자나 null 이 들어오면 확정 계산에서 예외가 나 방이 멈췄고, 긴 문자열은 그대로 저장·방송됐다.
 * 그래서 처리 전에 여기서 모양과 길이를 본다.
 */
export const WS_LIMITS = {
  /** 30분 칸 하루치(48칸)보다 많은 구간은 나올 수 없다 */
  maxTimeRanges: 48,
  maxTimeLength: 20,
  /** 달력에 고를 수 있는 개수 상한이 없어 1년치로 둔다 */
  maxDates: 366,
  maxDateLength: 32,
  maxChatLength: 500,
  maxIdLength: 128,
  maxLabelLength: 100,
  maxAddressLength: 255,
} as const;

/** 소켓 메시지 하나의 최대 크기(바이트). socket.io 기본값은 1MB */
export const WS_MAX_BUFFER = 64 * 1024;

const isShortString = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max;

const isStringList = (v: unknown, maxItems: number, maxLength: number) =>
  Array.isArray(v) &&
  v.length <= maxItems &&
  v.every((item) => isShortString(item, maxLength));

const field = (payload: unknown, key: string): unknown =>
  typeof payload === 'object' && payload !== null
    ? (payload as Record<string, unknown>)[key]
    : undefined;

export const validTimes = (payload: unknown): string[] | null => {
  const times = field(payload, 'times');
  return isStringList(times, WS_LIMITS.maxTimeRanges, WS_LIMITS.maxTimeLength)
    ? (times as string[])
    : null;
};

export const validDates = (payload: unknown): string[] | null => {
  const dates = field(payload, 'dates');
  return isStringList(dates, WS_LIMITS.maxDates, WS_LIMITS.maxDateLength)
    ? (dates as string[])
    : null;
};

export const validChatText = (payload: unknown): string | null => {
  const text = field(payload, 'text');
  if (typeof text !== 'string') return null;
  if (text.trim().length === 0 || text.length > WS_LIMITS.maxChatLength)
    return null;
  return text;
};

export const validId = (payload: unknown, key: string): string | null => {
  const id = field(payload, key);
  return isShortString(id, WS_LIMITS.maxIdLength) ? id : null;
};

export const validBoolean = (payload: unknown, key: string): boolean | null => {
  const v = field(payload, key);
  return typeof v === 'boolean' ? v : null;
};

/** 메뉴 제외는 code·label 만 받는다. 다른 필드는 저장하지 않는다 */
export const validMenuItem = (
  payload: unknown,
): { code: string; label: string } | null => {
  const code = field(payload, 'code');
  const label = field(payload, 'label');
  if (!isShortString(code, WS_LIMITS.maxIdLength)) return null;
  if (!isShortString(label, WS_LIMITS.maxLabelLength)) return null;
  return { code, label };
};

export const validLocation = (
  payload: unknown,
): { lat: number; lng: number; address: string } | null => {
  const lat = field(payload, 'lat');
  const lng = field(payload, 'lng');
  const address = field(payload, 'address') ?? '';
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90)
    return null;
  if (typeof lng !== 'number' || !Number.isFinite(lng) || Math.abs(lng) > 180)
    return null;
  if (
    typeof address !== 'string' ||
    address.length > WS_LIMITS.maxAddressLength
  )
    return null;
  return { lat, lng, address };
};

/** 다른 action-rejected 와 같은 {reason, stage, message} 모양으로 보낸 사람에게만 알린다 */
export const rejectInvalid = (
  client: Socket,
  stage: string | undefined,
  message = '보낸 값이 올바르지 않아요. 다시 시도해 주세요.',
) => {
  client.emit('action-rejected', { reason: 'invalid', stage, message });
};

/** 화면이 같이 보낸 단계 번호(stageSeq). 0 이상 정수가 아니면 undefined(옛 화면처럼 본다) */
export const seqOf = (payload: unknown): number | undefined => {
  const v = field(payload, 'stageSeq');
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
    ? v
    : undefined;
};

/** 화면이 붙이는 채팅 id. 없으면 ''(예전 화면), 형식이 틀리면 null */
export const validClientMessageId = (payload: unknown): string | null => {
  const v = field(payload, 'clientMessageId');
  if (v === undefined || v === null) return '';
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
};

/** chat-sync 의 afterSeq. 0 이상 정수가 아니면 0 */
export const afterSeqOf = (payload: unknown): number => {
  const v = field(payload, 'afterSeq');
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
};
