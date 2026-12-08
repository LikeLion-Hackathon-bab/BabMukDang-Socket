import { isSamePlaceRef, parsePlaceRef } from 'src/domain/common/place-ref';
import type { LocationCandidate } from 'src/domain/location/types/location.type';
import type { FinalState } from '../types/room.type';
import { fromOffsetDateTime } from './meeting-time';

/**
 * Spring 결과 저장 뒤 방 확정값을 맞추는 규칙(contracts/meeting-result.md, invitation-result.md).
 * 소켓·Spring 호출 없이 값만 바꾸는 순수 함수다. 바뀌었으면 true.
 */

/** 보내기 전에 확정값 일부를 떠 둔다. pinSent 와 짝이다 */
export function snapshotSent<K extends keyof FinalState>(
  final: FinalState,
  keys: readonly K[],
): Pick<FinalState, K> {
  const out = {} as Pick<FinalState, K>;
  for (const k of keys) out[k] = final[k];
  return structuredClone(out);
}

/**
 * 저장을 기다리는 동안 확정값이 바뀌었어도 보낸 값으로 되돌린다(S1). 달라졌었으면 true(다시 알려야 함)
 */
export function pinSent<K extends keyof FinalState>(
  final: FinalState,
  sent: Pick<FinalState, K>,
): boolean {
  const now = {} as Pick<FinalState, K>;
  for (const k of Object.keys(sent) as K[]) now[k] = final[k];
  const drifted = JSON.stringify(now) !== JSON.stringify(sent);
  Object.assign(final, sent);
  return drifted;
}

/**
 * Spring 이 이미 다른 식당으로 확정했다고 하면(409 data) 그 값으로 맞춘다.
 * 저장된 장소 참조가 있으면 그 참조를 쓰고, 옛 값이라 글자만 있으면 글자만 둔다(#176).
 * 같은 이름·같은 카카오 id 면 바꾸지 않는다.
 */
export function adoptRestaurant(
  final: FinalState,
  label: string,
  rawRef: unknown,
): boolean {
  const ref = parsePlaceRef(rawRef);
  const current = final.restaurant;
  if (current?.label === label && current.ref?.placeId === ref?.placeId)
    return false;
  final.restaurant = { id: ref?.placeId ?? '', label, ...(ref && { ref }) };
  return true;
}

/** 초대 409: 저장된 장소. 같은 카카오 id 의 후보가 있으면 그 후보를 통째로 쓴다(리뷰 S6) */
export function adoptLocation(
  final: FinalState,
  label: string,
  rawRef: unknown,
  candidates: Iterable<LocationCandidate> = [],
): boolean {
  const ref = parsePlaceRef(rawRef);
  const current = final.location;
  if (current?.label === label && current.ref.placeId === ref?.placeId)
    return false;
  const known = ref
    ? Array.from(candidates).find((c) => isSamePlaceRef(c.ref, ref))
    : undefined;
  // 참조가 없는 옛 값은 글자만 둔다. 화면은 글자를 보이고 지도는 그리지 않는다
  final.location = known ?? { id: '', label, ref: ref ?? { query: label } };
  return true;
}

/**
 * 초대 409: 저장된 시각을 방의 날짜·시간 형식에 맞춘다(재리뷰 R2-13).
 * 날짜는 방이 쓰던 형식('YYYY-MM-DD' 또는 'YY. MM. DD')을 따르고, 시간은 그 시각으로
 * 시작하는 선택지('HH:mm–HH:mm', picked)가 있으면 그 범위를 쓴다.
 */
export function adoptMeetingAt(
  final: FinalState,
  storedAt: string,
  picked: readonly string[] = [],
): boolean {
  const when = fromOffsetDateTime(storedAt);
  if (!when) return false;
  const [yy, mm, dd] = when.date.split('. ');
  const date = /^\d{4}-\d{2}-\d{2}/.test(final.date ?? '')
    ? `20${yy}-${mm}-${dd}`
    : when.date;
  const range = picked.find((t) => new RegExp(`^${when.time}\\s*[–-]`).test(t));
  final.date = date;
  // 보낸 시간 범위가 같은 시각으로 시작하면(날짜만 달랐음) 합의된 범위를 그대로 둔다(후속 리뷰 FU-9)
  if (!new RegExp(`^${when.time}(\\s*[–-]|$)`).test(final.time ?? ''))
    final.time = range ?? when.time;
  return true;
}
