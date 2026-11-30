import { RoomStoreService } from 'src/domain/room/services/room.service';
import { MenuService } from './menu.service';

/** #155: AI 메뉴 다시 추천받기 */
const quiet = { log: () => {}, error: () => {}, warn: () => {} };

function setup() {
  const store = new RoomStoreService(quiet as never, {} as never);
  const menu = new MenuService(store);
  // 추천 서버 대신 고정 목록(기본 메뉴판 FALLBACK_MENUS 만으로 채워진다)
  jest.spyOn(menu, 'getMenuRecommendation').mockResolvedValue([]);
  const R = 'announcement:1';
  store.seedFromAnnouncement(R, {
    announcementId: '1',
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: ['1', '2'].map((u) => ({ userId: u, userName: u })) as never,
    recentMenu: [] as never,
  });
  store.setStage(R, 'menu');
  return { store, menu, R };
}

const labels = (ms: { label: string }[]) => ms.map((m) => m.label);

describe('메뉴 다시 추천받기', () => {
  it('앞에 보인 메뉴를 빼고 새 메뉴판을 만들고, 선택과 준비를 푼다', async () => {
    const { store, menu, R } = setup();
    const first = labels((await menu.getStepState(R))!.availableMenus);
    expect(first).toHaveLength(6);
    menu.selectMenu(R, '1', first[0]);
    store.getParticipants(R).get('1')!.ready = true;

    expect(store.rerollMenu(R)).toBe('ok');
    const second = labels((await menu.getStepState(R))!.availableMenus);
    expect(second).toHaveLength(6);
    expect(second.filter((l) => first.includes(l))).toEqual([]);
    expect(menu.getAllUserSelectionsSerialized(R)).toEqual([]);
    expect(store.getParticipants(R).get('1')!.ready).toBe(false);
    expect(store.menuRerollsLeft(R)).toBe(1);

    expect(store.rerollMenu(R)).toBe('ok');
    const third = labels((await menu.getStepState(R))!.availableMenus);
    expect(third.filter((l) => [...first, ...second].includes(l))).toEqual([]);
    expect(store.menuRerollsLeft(R)).toBe(0);
    expect(store.rerollMenu(R)).toBe('limit');
  });

  it('새 메뉴가 모자라면 앞의 메뉴로 6개를 채운다', async () => {
    const { store, menu, R } = setup();
    store.menuRerollMax = 10;
    for (let i = 0; i < 5; i++) {
      await menu.getStepState(R);
      expect(store.rerollMenu(R)).toBe('ok');
    }
    expect((await menu.getStepState(R))!.availableMenus).toHaveLength(6);
  });

  it('메뉴 단계가 아니면 거절한다', () => {
    const { store, R } = setup();
    store.setStage(R, 'restaurant');
    expect(store.rerollMenu(R)).toBe('not-menu');
  });

  it('메뉴판 초기 상태에 남은 횟수를 싣는다', async () => {
    const { store, menu, R } = setup();
    await menu.getStepState(R);
    const sent: any[] = [];
    store
      .getEventEmitter()
      .on('initial-state-response', (p: unknown) => sent.push(p));
    store.getEventEmitter().emit('request-initial-state', {
      roomId: R,
      stage: 'menu',
    });
    await new Promise((r) => setImmediate(r));
    expect(sent[0].initialState.rerollsLeft).toBe(2);
  });
});
