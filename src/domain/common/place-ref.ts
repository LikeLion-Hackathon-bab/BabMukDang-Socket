/**
 * 장소 참조(#176). 카카오 로컬 API 결과(이름·주소·좌표·전화·분류)는 저장하지 않고,
 * 다시 찾는 데 필요한 값만 둔다. 카카오가 저장해도 된다고 한 값은 장소 id·place_url 뿐이다.
 *
 * - placeId·placeUrl: 카카오 장소 id 와 장소 페이지 주소
 * - query: 다시 찾을 검색어. 사용자가 친 말, 우리 메뉴 이름, 사용자가 쓴 공고 장소
 * - near: 검색 기준점. 다른 장소 참조이거나 사용자가 정한 점
 * - lat·lng: 사용자가 정한 점만(지도 클릭, 현재 위치, 지도 가운데). 카카오 좌표는 넣지 않는다
 *
 * 이름·좌표가 필요하면 그때 카카오에 다시 검색해 placeId 가 같은 결과를 쓴다(KakaoLocal.resolve).
 */
export interface PlaceRef {
  placeId?: string;
  placeUrl?: string;
  query?: string;
  near?: PlaceRef;
  /** 카카오 분류 그룹 코드(FD6 음식점 등). 처음 검색과 같은 조건으로 다시 찾을 때 쓴다 */
  group?: string;
  lat?: number;
  lng?: number;
}

/** near 를 몇 겹까지 받는가. 식당 → 약속 장소 → 공고 장소 */
export const PLACE_REF_MAX_DEPTH = 3;
export const PLACE_QUERY_MAX = 100;
const KAKAO_PLACE_URL = /^https?:\/\/place\.map\.kakao\.com\/(\d{1,20})$/;
const PLACE_ID = /^\d{1,20}$/;

const finite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);

/** 카카오 장소 페이지 주소. id 로 만든다 */
export const kakaoPlaceUrl = (placeId: string) =>
  `https://place.map.kakao.com/${placeId}`;

/**
 * 화면·Spring 이 보낸 값을 장소 참조로 고친다. 모르는 칸은 버린다.
 * 점(lat·lng)이거나 검색어(query)가 있어야 한다. 아니면 undefined.
 */
export function parsePlaceRef(raw: unknown, depth = 1): PlaceRef | undefined {
  if (!raw || typeof raw !== 'object' || depth > PLACE_REF_MAX_DEPTH)
    return undefined;
  const r = raw as Record<string, unknown>;
  if (finite(r.lat) && finite(r.lng)) {
    if (r.lat < -90 || r.lat > 90 || r.lng < -180 || r.lng > 180)
      return undefined;
    return { lat: r.lat, lng: r.lng };
  }
  const query =
    typeof r.query === 'string' ? r.query.trim().replace(/\s+/g, ' ') : '';
  if (query.length < 1 || query.length > PLACE_QUERY_MAX) return undefined;
  const out: PlaceRef = { query };
  const placeId = typeof r.placeId === 'number' ? String(r.placeId) : r.placeId;
  if (typeof placeId === 'string' && PLACE_ID.test(placeId)) {
    out.placeId = placeId;
    // 링크는 같은 id 의 카카오 장소 페이지만 받는다
    const m =
      typeof r.placeUrl === 'string' ? KAKAO_PLACE_URL.exec(r.placeUrl) : null;
    out.placeUrl =
      m && m[1] === placeId ? (r.placeUrl as string) : kakaoPlaceUrl(placeId);
  }
  if (typeof r.group === 'string' && /^[A-Z]{2}\d$/.test(r.group))
    out.group = r.group;
  if (r.near !== undefined) {
    const near = parsePlaceRef(r.near, depth + 1);
    if (near) out.near = near;
  }
  return out;
}

/** 사용자가 정한 점인가 */
export const isPoint = (
  ref: PlaceRef | undefined,
): ref is PlaceRef & { lat: number; lng: number } =>
  !!ref && finite(ref.lat) && finite(ref.lng);

/** 두 좌표 사이 거리(m) */
export function distanceMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 같은 장소로 보는 거리(m). 지도에서 거의 같은 곳을 누른 경우를 묶는다 */
export const SAME_PLACE_METERS = 30;

/** 같은 장소인가: 카카오 id 가 같거나, 둘 다 사용자가 정한 점이고 30m 안 */
export function isSamePlaceRef(a: PlaceRef, b: PlaceRef): boolean {
  if (a.placeId && b.placeId) return a.placeId === b.placeId;
  if (isPoint(a) && isPoint(b))
    return distanceMeters(a, b) <= SAME_PLACE_METERS;
  return false;
}
