import { isPoint, PlaceRef } from './place-ref';

/** 카카오 키워드·주소 검색 결과 한 건. 화면에 보내고 버린다(저장하지 않는다) */
export interface KakaoPlaceDoc {
  id: string;
  place_name: string;
  x: string;
  y: string;
  [key: string]: unknown;
}

export interface KeywordOptions {
  /** 기준점. 있으면 가까운 순 */
  center?: { lat: number; lng: number };
  radius?: number;
  categoryGroupCode?: string;
  page?: number;
  size?: number;
}

/** 다시 찾은 장소. 이번 응답에만 쓴다 */
export interface ResolvedPlace {
  lat: number;
  lng: number;
  /** 카카오 검색 결과(사용자가 정한 점이면 없음) */
  doc?: KakaoPlaceDoc;
}

/** 검색 결과를 몇 쪽까지 보는가(한 쪽 15개, 카카오는 45개까지 준다) */
const MAX_PAGES = 3;

/**
 * 카카오 로컬 REST 호출(#176). 결과를 기억하지 않는다. 같은 요청이 동시에 들어오면 하나로 묶기만 한다.
 */
export class KakaoLocal {
  timeoutMs = 5000;
  private readonly running = new Map<string, Promise<unknown>>();

  private once<T>(key: string, run: () => Promise<T>): Promise<T> {
    const found = this.running.get(key) as Promise<T> | undefined;
    if (found) return found;
    const p = run().finally(() => this.running.delete(key));
    this.running.set(key, p);
    return p;
  }

  private async get<T>(path: string, params: Record<string, string>) {
    const url = new URL(
      path,
      process.env.KAKAO_LOCAL_BASE_URL ?? 'https://dapi.kakao.com',
    );
    const full = `${url.toString()}?${new URLSearchParams(params)}`;
    return this.once(full, async () => {
      const response = await fetch(full, {
        headers: { Authorization: `KakaoAK ${process.env.KAKAO_REST_KEY}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok)
        throw new Error(`Kakao local ${path} failed (${response.status})`);
      return (await response.json()) as T;
    });
  }

  async keyword(
    query: string,
    o: KeywordOptions = {},
  ): Promise<{ documents: KakaoPlaceDoc[]; isEnd: boolean }> {
    const params: Record<string, string> = {
      query,
      size: String(o.size ?? 15),
    };
    if (o.page && o.page > 1) params.page = String(o.page);
    if (o.categoryGroupCode) params.category_group_code = o.categoryGroupCode;
    if (o.center) {
      params.x = String(o.center.lng);
      params.y = String(o.center.lat);
      if (o.radius) params.radius = String(o.radius);
      params.sort = 'distance';
    } else {
      params.sort = 'accuracy';
    }
    const res = await this.get<{
      documents?: KakaoPlaceDoc[];
      meta?: { is_end?: boolean };
    }>('/v2/local/search/keyword', params);
    return {
      documents: Array.isArray(res.documents) ? res.documents : [],
      isEnd: res.meta?.is_end ?? true,
    };
  }

  private async address(query: string): Promise<KakaoPlaceDoc | undefined> {
    const res = await this.get<{
      documents?: Array<{ address_name?: string; x: string; y: string }>;
    }>('/v2/local/search/address', { query, size: '1' });
    const d = res.documents?.[0];
    return d
      ? { id: '', place_name: d.address_name ?? query, x: d.x, y: d.y }
      : undefined;
  }

  /**
   * 장소 참조를 다시 찾는다. 점이면 그 점, 아니면 검색어로 찾아 placeId 가 같은 결과.
   * placeId 가 없는 참조(공고 장소 글자)는 첫 결과, 그래도 없으면 주소 검색 첫 결과.
   * 못 찾으면 undefined. 카카오 호출이 실패하면 throw.
   */
  async resolve(ref: PlaceRef | undefined): Promise<ResolvedPlace | undefined> {
    if (!ref) return undefined;
    if (isPoint(ref)) return { lat: ref.lat, lng: ref.lng };
    if (!ref.query) return undefined;
    const base = ref.near ? await this.resolve(ref.near) : undefined;
    const center = base ? { lat: base.lat, lng: base.lng } : undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { documents, isEnd } = await this.keyword(ref.query, {
        center,
        page,
        categoryGroupCode: ref.group,
      });
      const doc = ref.placeId
        ? documents.find((d) => String(d.id) === ref.placeId)
        : documents[0];
      if (doc) return toResolved(doc);
      if (!ref.placeId || isEnd) break;
    }
    if (ref.placeId) return undefined;
    const addr = await this.address(ref.query);
    return addr ? toResolved(addr) : undefined;
  }
}

function toResolved(doc: KakaoPlaceDoc): ResolvedPlace | undefined {
  const lat = Number(doc.y);
  const lng = Number(doc.x);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  return { lat, lng, doc };
}
