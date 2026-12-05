import { toKstMeetingDate } from 'src/domain/room/services/meeting-time';

/**
 * 초대방 시간 고르기에서 이미 지난 시각을 막는다.
 * 확정 날짜가 오늘(한국 날짜)이면 시작 시각이 지금보다 늦은 구간만 받는다.
 * 지금이 13:00:00 이면 13:00 에 시작하는 칸도 지난 것으로 본다(시작하자마자 지난 약속이 된다).
 * 확정 날짜가 어제 이전이면 모든 시각이 지난 것이다. 날짜를 모르면 막지 않는다.
 */
const KST = 'Asia/Seoul';

export function kstNow(nowMs: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: KST,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes:
      (Number(get('hour')) % 24) * 60 +
      Number(get('minute')) +
      Number(get('second')) / 60,
  };
}

/**
 * 이 값 이하에서 시작하는 구간은 지난 시각이다(하루 시작부터 분 단위).
 * 막을 것이 없으면 -Infinity, 전부 지났으면 Infinity.
 */
export function pastCutoffMinutes(
  date: string | undefined,
  nowMs: number = Date.now(),
): number {
  const meetingDate = toKstMeetingDate(date);
  if (!meetingDate) return Number.NEGATIVE_INFINITY;
  const now = kstNow(nowMs);
  if (meetingDate > now.date) return Number.NEGATIVE_INFINITY;
  if (meetingDate < now.date) return Number.POSITIVE_INFINITY;
  return now.minutes;
}

/** 'HH:mm–HH:mm' 의 시작 시각(분). 읽을 수 없으면 null */
export function rangeStartMinutes(range: string): number | null {
  const m = /^(\d{1,2}):(\d{2})\s*[–-]/.exec(range.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 고른 구간 중 지난 시각에 시작하는 것이 있는지 */
export function hasPastRange(times: string[], cutoff: number): boolean {
  if (cutoff === Number.NEGATIVE_INFINITY) return false;
  return times.some((t) => {
    const start = rangeStartMinutes(t);
    return start !== null && start <= cutoff;
  });
}

/**
 * 공통 구간에서 지난 부분을 잘라 낸다. 칸 단위(30분)에 맞춰 지금 다음 칸부터 남긴다.
 * 예) 지금 13:10, 공통 12:30–14:00 → 13:30–14:00
 */
export function dropPastPart(
  ranges: [number, number][],
  cutoff: number,
  slotMinutes = 30,
): [number, number][] {
  if (cutoff === Number.NEGATIVE_INFINITY) return ranges;
  if (cutoff === Number.POSITIVE_INFINITY) return [];
  const firstAllowed = (Math.floor(cutoff / slotMinutes) + 1) * slotMinutes;
  const out: [number, number][] = [];
  for (const [s, e] of ranges) {
    const start = s > cutoff ? s : Math.max(s, firstAllowed);
    if (start < e) out.push([start, e]);
  }
  return out;
}

export const PAST_TIME_MESSAGE =
  '이미 지난 시각은 고를 수 없어요. 지금 이후 시각을 골라 주세요.';
