/** 식당 검색 강화 (리뷰 608d164 M3·M4): 진행 중 검색 공유, Kakao 시간 제한 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { RestaurantService } from './restaurant.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';

const quiet = { log: () => {}, error: () => {}, warn: () => {} };

describe('RestaurantService 검색', () => {
  let server: http.Server;
  let calls = 0;
  let delayMs = 0;
  let lastUrl = '';
  beforeEach(async () => {
    calls = 0;
    delayMs = 0;
    server = http.createServer((req, res) => {
      calls++;
      lastUrl = req.url ?? '';
      const t = setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            documents: [{ id: 'k1', place_name: '초밥집', x: '127', y: '37' }],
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
    expect(store.getRoom(roomId)!.restaurant!.initialRestaurants).toHaveLength(
      1,
    );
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
    const pinPlace = (store: RoomStoreService, roomId: string) => {
      store.getFinalState(roomId)!.location = {
        id: 'c1',
        placeName: '초밥집',
        lat: 37,
        lng: 127,
        address: '서울 어딘가',
        placeType: { key: 'sushi', label: '초밥·롤' },
        placeId: '777',
        placeUrl: 'https://place.map.kakao.com/777',
      };
    };

    it('그 식당을 맨 앞에 두고, 검색 결과의 같은 식당(이름 같고 30m 안)은 한 번만 보인다', async () => {
      const { store, svc, roomId } = setup();
      pinPlace(store, roomId);
      const state = await svc.getStepState(roomId);
      const list = state!.initialRestaurants;
      expect(list[0]).toMatchObject({
        id: '777',
        place_name: '초밥집',
        category_name: '초밥·롤',
        place_url: 'https://place.map.kakao.com/777',
        pinned: true,
      });
      // 모의 검색 결과 k1 도 '초밥집'(127, 37) 이라 같은 곳으로 보고 뺀다
      expect(list).toHaveLength(1);
    });

    it('검색이 실패해도 그 식당은 고를 수 있고, 잠시 뒤 다시 찾아 뒤에 붙인다(고른 표 유지)', async () => {
      const { store, svc, roomId, sent, em } = setup();
      pinPlace(store, roomId);
      store.getFinalState(roomId)!.location!.placeName = '다른집';
      const good = process.env.KAKAO_LOCAL_BASE_URL;
      process.env.KAKAO_LOCAL_BASE_URL = 'http://127.0.0.1:1';
      const state = await svc.getStepState(roomId);
      expect(state!.initialRestaurants.map((r) => r.id)).toEqual(['777']);
      expect(state!.searchPending).toBe(true);
      expect(sent.some((s) => s.ev === 'notice')).toBe(true);
      state!.restaurantUserList.set('1', '777');
      // 쉬는 동안은 다시 찾지 않는다
      expect(await svc.retryPendingSearch(roomId)).toBe(false);
      // 쉬는 시간이 지난 뒤 들어오면 다시 찾아 방 전체에 보낸다
      (svc as unknown as { lastFailAt: Map<string, number> }).lastFailAt.set(
        roomId,
        0,
      );
      process.env.KAKAO_LOCAL_BASE_URL = good;
      sent.length = 0;
      em.emit('request-initial-state', {
        roomId,
        stage: 'restaurant',
        target: 'x',
      });
      await new Promise((r) => setTimeout(r, 200));
      const after = store.getRoom(roomId)!.restaurant!;
      expect(after.initialRestaurants.map((r) => r.id)).toEqual(['777', 'k1']);
      expect(after.searchPending).toBeUndefined();
      expect(after.restaurantUserList.get('1')).toBe('777');
      const init = sent.find((s) => s.ev === 'initial')!.payload as {
        target?: string;
      };
      expect(init.target).toBeUndefined();
    });

    it('식당이 아니면(placeType 없음) 예전처럼 검색 결과만', async () => {
      const { store, svc, roomId } = setup();
      store.getFinalState(roomId)!.location = {
        id: 'c2',
        placeName: '강남역',
        lat: 37.5,
        lng: 127.02,
        address: '',
      };
      const state = await svc.getStepState(roomId);
      expect(state!.initialRestaurants.map((r) => r.id)).toEqual(['k1']);
    });
  });

  it('만남 장소가 있으면 2km 안에서 가까운 순으로 찾는다', async () => {
    const { store, svc, roomId } = setup();
    store.getFinalState(roomId)!.location = {
      lat: 37.5003,
      lng: 127.0359,
    } as never;
    await svc.getStepState(roomId);
    const q = new URL(lastUrl, 'http://x').searchParams;
    expect(q.get('query')).toBe('초밥');
    expect(q.get('category_group_code')).toBe('FD6');
    expect(q.get('x')).toBe('127.0359');
    expect(q.get('y')).toBe('37.5003');
    expect(q.get('radius')).toBe('2000');
    expect(q.get('sort')).toBe('distance');
  });

  it('만남 장소 좌표가 없으면 반경 없이 정확도순으로 찾는다', async () => {
    const { svc, roomId } = setup();
    await svc.getStepState(roomId);
    const q = new URL(lastUrl, 'http://x').searchParams;
    expect(q.get('radius')).toBeNull();
    expect(q.get('sort')).toBe('accuracy');
  });
});
