/** 식당 검색 강화 (리뷰 608d164 M3·M4): 진행 중 검색 공유, Kakao 시간 제한 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { RestaurantService } from './restaurant.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { AnnouncementStageMap } from 'src/domain/common/types/stage';

const quiet = { log: () => {}, error: () => {}, warn: () => {} };

describe('RestaurantService 검색', () => {
  let server: http.Server;
  let calls = 0;
  let delayMs = 0;
  let lastUrl = '';
  /** 검색어별 결과. 없으면 k1 하나 */
  let docs: Record<string, unknown[]> = {};
  /** 이 검색어는 500 으로 실패 */
  let failQuery = '';
  beforeEach(async () => {
    calls = 0;
    delayMs = 0;
    docs = {};
    failQuery = '';
    server = http.createServer((req, res) => {
      calls++;
      lastUrl = req.url ?? '';
      const q = new URL(lastUrl, 'http://x').searchParams.get('query') ?? '';
      const t = setTimeout(() => {
        if (q === failQuery) {
          res.statusCode = 500;
          res.end('{}');
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            documents: docs[q] ?? [
              { id: 'k1', place_name: '초밥집', x: '127', y: '37' },
            ],
            meta: { is_end: true },
          }),
        );
      }, delayMs);
      req.on('close', () => clearTimeout(t));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    process.env.KAKAO_LOCAL_BASE_URL = `http://127.0.0.1:${port}`;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  function setup() {
    const store = new RoomStoreService(quiet as never, {} as never);
    const svc = new RestaurantService(store);
    const roomId = 'announcement:5';
    store.ensureRoom(roomId);
    store.setStage(roomId, 'restaurant');
    store.getFinalState(roomId)!.menu = { code: 'x', label: '초밥' };
    const sent: Array<{ ev: string; payload: unknown }> = [];
    const em = store.getEventEmitter();
    em.on('initial-state-response', (p: unknown) =>
      sent.push({ ev: 'initial', payload: p }),
    );
    em.on('room-notice', (p: unknown) =>
      sent.push({ ev: 'notice', payload: p }),
    );
    return { store, svc, roomId, sent, em };
  }

  it('M3: 단계 진입과 재접속이 겹쳐도 검색은 한 번, 두 응답 모두 같은 후보', async () => {
    const { store, roomId, sent, em } = setup();
    delayMs = 200;
    em.emit('request-initial-state', { roomId, stage: 'restaurant' });
    em.emit('request-initial-state', { roomId, stage: 'restaurant' });
    await new Promise((r) => setTimeout(r, 500));
    expect(calls).toBe(1);
    const inits = sent.filter((s) => s.ev === 'initial');
    expect(inits).toHaveLength(2);
    for (const i of inits)
      expect(
        (i.payload as { initialState: { initialRestaurants: unknown[] } })
          .initialState.initialRestaurants,
      ).toHaveLength(1);
    expect(sent.some((s) => s.ev === 'notice')).toBe(false);
    expect(store.getRoom(roomId)!.restaurant!.candidateIds).toEqual(['k1']);
  });

  it('M3: 고른 뒤 늦게 끝난 검색이 후보·선택을 덮지 않는다', async () => {
    const { store, svc, roomId } = setup();
    delayMs = 50;
    await svc.getStepState(roomId);
    store.getRoom(roomId)!.restaurant!.restaurantUserList.set('1', 'k1');
    await svc.getStepState(roomId);
    expect(calls).toBe(1);
    expect(store.getRoom(roomId)!.restaurant!.restaurantUserList.get('1')).toBe(
      'k1',
    );
  });

  it('M4: Kakao 가 응답하지 않으면 시간 제한 뒤 빈 후보와 안내를 보낸다', async () => {
    const { svc, store, roomId, sent, em } = setup();
    svc.searchTimeoutMs = 200;
    delayMs = 5000;
    em.emit('request-initial-state', { roomId, stage: 'restaurant' });
    await new Promise((r) => setTimeout(r, 600));
    expect(sent.map((s) => s.ev)).toEqual(['initial', 'notice']);
    expect(
      (sent[0].payload as { initialState: { searchFailed?: boolean } })
        .initialState.searchFailed,
    ).toBe(true);
    expect(sent[1].payload).toEqual({
      roomId,
      reason: 'search-failed',
      stage: 'restaurant',
      message: expect.any(String) as string,
    });
    // 실패는 저장하지 않아 다음 요청 때 다시 검색한다
    expect(store.getRoom(roomId)!.restaurant).toBeUndefined();
  });
  it('검색이 실패한 뒤 10초 안에는 다시 검색하지 않고, 요청한 사람에게만 빈 후보를 보낸다', async () => {
    const { svc, roomId, sent, em } = setup();
    svc.searchTimeoutMs = 200;
    delayMs = 5000;
    em.emit('request-initial-state', { roomId, stage: 'restaurant' });
    await new Promise((r) => setTimeout(r, 600));
    const before = calls;
    sent.length = 0;
    delayMs = 0;
    for (let i = 0; i < 5; i++)
      em.emit('request-initial-state', {
        roomId,
        stage: 'restaurant',
        target: 'sock-9',
      });
    await new Promise((r) => setTimeout(r, 200));
    expect(calls).toBe(before);
    expect(sent.filter((s) => s.ev === 'notice')).toHaveLength(0);
    expect(sent).toHaveLength(5);
    expect(
      sent.every((s) => (s.payload as { target?: string }).target === 'sock-9'),
    ).toBe(true);
    // 간격이 지나면 다시 검색한다
    svc.searchRetryMs = 0;
    em.emit('request-initial-state', { roomId, stage: 'restaurant' });
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBe(before + 1);
  });

  describe('약속 장소가 식당일 때', () => {
    const pinDoc = {
      id: '777',
      place_name: '초밥집',
      category_name: '음식점 > 일식 > 초밥,롤',
      place_url: 'http://place.map.kakao.com/777',
      x: '127',
      y: '37',
    };
    const pinPlace = (store: RoomStoreService, roomId: string) => {
      store.getFinalState(roomId)!.location = {
        id: 'c1',
        label: '스시',
        ref: { placeId: '777', query: '스시' },
        placeType: { key: 'sushi', label: '초밥·롤' },
      };
      docs['스시'] = [{ id: '1' }, pinDoc];
    };

    it('그 식당을 다시 찾아 맨 앞에 두고, 검색 결과의 같은 식당은 한 번만 보인다', async () => {
      const { store, svc, roomId } = setup();
      pinPlace(store, roomId);
      docs['초밥'] = [pinDoc, { id: 'k1', place_name: 'a', x: '1', y: '2' }];
      const view = await svc.loadView(roomId);
      expect(view!.restaurants[0]).toMatchObject({
        id: '777',
        place_name: '초밥집',
        place_url: 'http://place.map.kakao.com/777',
        pinned: true,
      });
      expect(view!.restaurants.map((r) => r.id)).toEqual(['777', 'k1']);
      expect(store.getRoom(roomId)!.restaurant).toMatchObject({
        candidateIds: ['777', 'k1'],
        pinnedId: '777',
      });
    });

    it("(#188) 이름을 비워 두면 장소 검색어 대신 '{메뉴} 식당', 적으면 그 이름", async () => {
      const { store, svc, roomId } = setup();
      pinPlace(store, roomId);
      store.getFinalState(roomId)!.location!.label = '식당';
      docs['초밥'] = [pinDoc];
      await svc.loadView(roomId);
      store.getRoom(roomId)!.restaurant!.restaurantUserList.set('1', '777');
      expect(svc.calculateFinalRestaurant(roomId)).toEqual({
        id: '777',
        label: '초밥 식당',
        ref: { placeId: '777', query: '스시' },
        pinned: true,
      });
      expect(svc.nameRestaurant(roomId, '777', '역 앞 스시집')).toBe(true);
      expect(svc.calculateFinalRestaurant(roomId)!.label).toBe('역 앞 스시집');
    });

    it('주변 검색이 실패해도 그 식당은 고를 수 있고, 다음 요청 때 다시 찾아 뒤에 붙인다(고른 표 유지)', async () => {
      const { store, svc, roomId, sent, em } = setup();
      pinPlace(store, roomId);
      failQuery = '초밥';
      const state = await svc.getStepState(roomId);
      expect(state!.candidateIds).toEqual(['777']);
      expect(state!.searchPending).toBe(true);
      expect(sent.some((s) => s.ev === 'notice')).toBe(true);
      state!.restaurantUserList.set('1', '777');
      failQuery = '';
      svc.searchRetryMs = 0;
      sent.length = 0;
      em.emit('request-initial-state', {
        roomId,
        stage: 'restaurant',
        target: 'x',
      });
      await new Promise((r) => setTimeout(r, 200));
      const after = store.getRoom(roomId)!.restaurant!;
      expect(after.candidateIds).toEqual(['777', 'k1']);
      expect(after.searchPending).toBeUndefined();
      expect(after.restaurantUserList.get('1')).toBe('777');
      const init = sent.find((s) => s.ev === 'initial')!.payload as {
        target?: string;
      };
      // 실패를 방 전체에 알렸으니 첫 성공도 방 전체로
      expect(init.target).toBeUndefined();
    });

    it('다시 찾는 검색을 기다리는 동안 메뉴 단계로 돌아가면 식당 초기 상태를 보내지 않는다', async () => {
      const { store, svc, roomId, sent, em } = setup();
      pinPlace(store, roomId);
      failQuery = '초밥';
      await svc.getStepState(roomId);
      expect(store.getRoom(roomId)!.restaurant!.searchPending).toBe(true);
      failQuery = '';
      svc.searchRetryMs = 0;
      delayMs = 200;
      sent.length = 0;
      em.emit('request-initial-state', { roomId, stage: 'restaurant' });
      await new Promise((r) => setTimeout(r, 20));
      expect(store.recoordinate(roomId, 'menu', AnnouncementStageMap)).toBe(
        'ok',
      );
      await new Promise((r) => setTimeout(r, 500));
      expect(sent.filter((s) => s.ev === 'initial')).toEqual([]);
    });

    it('식당이 아니면(placeType 없음) 예전처럼 검색 결과만', async () => {
      const { store, svc, roomId } = setup();
      store.getFinalState(roomId)!.location = {
        id: 'c2',
        label: '강남역',
        ref: { placeId: '5', query: '강남역' },
      };
      docs['강남역'] = [
        { id: '5', place_name: '강남역', x: '127.02', y: '37.5' },
      ];
      const state = await svc.getStepState(roomId);
      expect(state!.candidateIds).toEqual(['k1']);
    });
  });

  describe('저장하는 값(#176)', () => {
    it('검색은 처음 한 번만 서버가 하고, 방 상태에는 후보 id 만 둔다. 다음부터는 id 와 검색 조건만 준다', async () => {
      const { store, svc, roomId } = setup();
      store.getFinalState(roomId)!.location = {
        id: 'c',
        label: '지도에서 고른 위치',
        ref: { lat: 37.5, lng: 127 },
      };
      docs['초밥'] = [
        { id: 'a', place_name: 'A', x: '1', y: '2' },
        { id: 'b', place_name: 'B', x: '1', y: '2' },
      ];
      const first = await svc.loadView(roomId);
      expect(first!.restaurants.map((r) => r.name)).toEqual(['A', 'B']);
      const stored = store.getRoom(roomId)!.restaurant!;
      expect(stored.candidateIds).toEqual(['a', 'b']);
      expect(JSON.stringify(stored)).not.toContain('place_name');
      const before = calls;
      const again = await svc.loadView(roomId);
      expect(calls).toBe(before);
      expect(svc.serialize(roomId, again!)).toEqual({
        initialRestaurants: [],
        candidateIds: ['a', 'b'],
        searchRef: {
          query: '초밥',
          group: 'FD6',
          radius: 2000,
          near: { lat: 37.5, lng: 127 },
        },
        restaurantUserList: [],
        names: {},
      });
    });

    it('사람이 적은 식당 이름은 후보에만 붙고, 확정하면 그 이름이 대체 글자가 된다', async () => {
      const { store, svc, roomId } = setup();
      await svc.loadView(roomId);
      expect(svc.nameRestaurant(roomId, 'nope', '우리집')).toBe(false);
      expect(svc.nameRestaurant(roomId, 'k1', 'x'.repeat(41))).toBe(false);
      expect(svc.nameRestaurant(roomId, 'k1', '  역 앞  초밥 ')).toBe(true);
      store.getRoom(roomId)!.restaurant!.restaurantUserList.set('1', 'k1');
      expect(svc.calculateFinalRestaurant(roomId)!.label).toBe('역 앞 초밥');
      expect(svc.nameRestaurant(roomId, 'k1', '')).toBe(true);
      expect(svc.calculateFinalRestaurant(roomId)!.label).toBe('초밥 식당');
    });

    it('확정 식당은 메뉴 이름·음식점 분류·약속 장소 참조로 다시 찾게 둔다', async () => {
      const { store, svc, roomId } = setup();
      store.getFinalState(roomId)!.location = {
        id: 'c2',
        label: '강남역',
        ref: { placeId: '5', query: '강남역' },
      };
      docs['강남역'] = [
        { id: '5', place_name: '강남역', x: '127.02', y: '37.5' },
      ];
      await svc.loadView(roomId);
      store.getRoom(roomId)!.restaurant!.restaurantUserList.set('1', 'k1');
      expect(svc.calculateFinalRestaurant(roomId)).toEqual({
        id: 'k1',
        label: '초밥 식당',
        ref: {
          placeId: 'k1',
          placeUrl: 'https://place.map.kakao.com/k1',
          query: '초밥',
          group: 'FD6',
          near: { placeId: '5', query: '강남역' },
        },
      });
    });
  });

  it('만남 장소가 있으면 2km 안에서 가까운 순으로 찾는다', async () => {
    const { store, svc, roomId } = setup();
    store.getFinalState(roomId)!.location = {
      id: 'c',
      label: '지도에서 고른 위치',
      ref: { lat: 37.5003, lng: 127.0359 },
    };
    await svc.getStepState(roomId);
    const q = new URL(lastUrl, 'http://x').searchParams;
    expect(q.get('query')).toBe('초밥');
    expect(q.get('category_group_code')).toBe('FD6');
    expect(q.get('x')).toBe('127.0359');
    expect(q.get('y')).toBe('37.5003');
    expect(q.get('radius')).toBe('2000');
    expect(q.get('sort')).toBe('distance');
  });

  it('(AI3-06) 분류용 메뉴 이름은 간판 이름으로 찾고 다시 찾는 조건도 같다', async () => {
    const { store, svc, roomId } = setup();
    store.getFinalState(roomId)!.menu = {
      code: 'x',
      label: '돼지고기김치찌개',
    };
    await svc.getStepState(roomId);
    expect(new URL(lastUrl, 'http://x').searchParams.get('query')).toBe(
      '김치찌개',
    );
    expect(svc.searchRefOf(roomId)?.query).toBe('김치찌개');
  });

  it('만남 장소 좌표가 없으면 반경 없이 정확도순으로 찾는다', async () => {
    const { svc, roomId } = setup();
    await svc.getStepState(roomId);
    const q = new URL(lastUrl, 'http://x').searchParams;
    expect(q.get('radius')).toBeNull();
    expect(q.get('sort')).toBe('accuracy');
  });

  it('만남 장소를 카카오에서 다시 찾지 못하면 전국 검색 대신 검색 실패로 알린다', async () => {
    const { store, roomId, sent, em } = setup();
    docs['없어진 곳'] = [];
    store.getFinalState(roomId)!.location = {
      id: 'c',
      label: '없어진 곳',
      ref: { placeId: '404', query: '없어진 곳' },
    };
    em.emit('request-initial-state', { roomId, stage: 'restaurant' });
    await new Promise((r) => setTimeout(r, 300));
    expect(
      (sent[0].payload as { initialState: { searchFailed?: boolean } })
        .initialState.searchFailed,
    ).toBe(true);
    // 메뉴로 전국을 찾지 않았다
    expect(new URL(lastUrl, 'http://x').searchParams.get('query')).toBe(
      '없어진 곳',
    );
  });
});
