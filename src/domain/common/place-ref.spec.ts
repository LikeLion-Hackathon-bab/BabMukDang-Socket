import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { isSamePlaceRef, parsePlaceRef } from './place-ref';
import { KakaoLocal } from './kakao-local';

describe('장소 참조(#176)', () => {
  it('모르는 칸(이름·주소·좌표 문자열)은 버리고, 링크는 같은 id 의 카카오 장소만 받는다', () => {
    expect(
      parsePlaceRef({
        placeId: '12',
        placeUrl: 'http://place.map.kakao.com/12',
        query: ' 강남  맛집 ',
        placeName: '어떤 식당',
        address: '서울',
        x: '127',
        y: '37',
      }),
    ).toEqual({
      placeId: '12',
      placeUrl: 'http://place.map.kakao.com/12',
      query: '강남 맛집',
    });
    expect(
      parsePlaceRef({
        placeId: '12',
        placeUrl: 'http://place.map.kakao.com/99',
        query: 'a',
      })?.placeUrl,
    ).toBe('https://place.map.kakao.com/12');
    expect(
      parsePlaceRef({ placeId: '1a', placeUrl: 'javascript:x', query: 'a' }),
    ).toEqual({ query: 'a' });
  });

  it('near 는 세 겹까지만 받는다', () => {
    const deep = {
      query: 'a',
      near: { query: 'b', near: { query: 'c', near: { query: 'd' } } },
    };
    expect(parsePlaceRef(deep)).toEqual({
      query: 'a',
      near: { query: 'b', near: { query: 'c' } },
    });
    expect(parsePlaceRef(deep, 2)).toEqual({
      query: 'a',
      near: { query: 'b' },
    });
  });

  it('같은 장소: 같은 id, 또는 30m 안의 점', () => {
    expect(
      isSamePlaceRef(
        { placeId: '1', query: 'a' },
        { placeId: '1', query: 'b' },
      ),
    ).toBe(true);
    expect(
      isSamePlaceRef(
        { placeId: '1', query: 'a' },
        { placeId: '2', query: 'a' },
      ),
    ).toBe(false);
    expect(
      isSamePlaceRef({ lat: 37, lng: 127 }, { lat: 37.0001, lng: 127 }),
    ).toBe(true);
    expect(
      isSamePlaceRef({ lat: 37, lng: 127 }, { lat: 37.01, lng: 127 }),
    ).toBe(false);
  });
});

describe('KakaoLocal.resolve(#176)', () => {
  let server: http.Server;
  const urls: string[] = [];
  let pages: Record<string, unknown[][]> = {};
  beforeEach(async () => {
    urls.length = 0;
    server = http.createServer((req, res) => {
      urls.push(req.url ?? '');
      const u = new URL(req.url ?? '', 'http://x');
      const q = u.searchParams.get('query') ?? '';
      const page = Number(u.searchParams.get('page') ?? '1');
      res.setHeader('content-type', 'application/json');
      if (u.pathname.endsWith('/address')) {
        res.end(
          JSON.stringify({
            documents: [{ address_name: q, x: '126.9', y: '37.55' }],
          }),
        );
        return;
      }
      const list = pages[q] ?? [];
      res.end(
        JSON.stringify({
          documents: list[page - 1] ?? [],
          meta: { is_end: page >= list.length },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    process.env.KAKAO_LOCAL_BASE_URL = `http://127.0.0.1:${port}`;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('점은 호출 없이 그 점이다', async () => {
    expect(await new KakaoLocal().resolve({ lat: 37, lng: 127 })).toEqual({
      lat: 37,
      lng: 127,
    });
    expect(urls).toHaveLength(0);
  });

  it('기준점 근처를 가까운 순으로 다시 검색해 같은 id 를 쪽을 넘겨 찾는다', async () => {
    pages = {
      마포: [[{ id: '1', place_name: '마포역', x: '126.94', y: '37.54' }]],
      김치찌개: [
        [{ id: '5', place_name: '가', x: '127', y: '37' }],
        [{ id: '7', place_name: '나', x: '127.1', y: '37.1' }],
      ],
    };
    const got = await new KakaoLocal().resolve({
      placeId: '7',
      query: '김치찌개',
      group: 'FD6',
      near: { query: '마포' },
    });
    expect(got).toMatchObject({ lat: 37.1, lng: 127.1, doc: { id: '7' } });
    const last = new URL(urls[urls.length - 1], 'http://x').searchParams;
    expect(last.get('x')).toBe('126.94');
    expect(last.get('sort')).toBe('distance');
    expect(last.get('category_group_code')).toBe('FD6');
    expect(last.get('page')).toBe('2');
  });

  it('id 가 없는 글자는 첫 결과, 검색 결과가 없으면 주소 검색', async () => {
    pages = {};
    const got = await new KakaoLocal().resolve({ query: '서울 마포구' });
    expect(got).toMatchObject({ lat: 37.55, lng: 126.9 });
  });

  it('id 를 끝내 못 찾으면 undefined', async () => {
    pages = { a: [[{ id: '1', place_name: 'x', x: '1', y: '2' }]] };
    expect(
      await new KakaoLocal().resolve({ placeId: '2', query: 'a' }),
    ).toBeUndefined();
  });
});
