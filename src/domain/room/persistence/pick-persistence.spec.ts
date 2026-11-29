/** #75: 메뉴·제외 메뉴·식당 선택도 스냅샷에 남아 재시작 뒤 돌아온다 */
import { RoomStoreService } from '../services/room.service';
import { MemoryRoomSnapshotStore } from './room-snapshot.store';
import { deserializeRoom } from './room-snapshot.codec';
import { MenuService } from 'src/domain/menu/services/menu.service';
import { ExcludeMenuService } from 'src/domain/exclude-menu/services/exclude-menu.service';
import { RestaurantService } from 'src/domain/restaurant/services/restaurant.service';

const logger = { log: () => {}, error: () => {}, warn: () => {} } as never;
const flush = () => new Promise<void>((r) => setImmediate(r));
const ROOM = 'announcement:9';

function setup(stage: 'menu' | 'exclude-menu' | 'restaurant') {
  const snap = new MemoryRoomSnapshotStore();
  const store = new RoomStoreService(logger, {} as never, snap);
  store.isInvitation = false;
  store.ensureRoom(ROOM);
  store.setStage(ROOM, stage);
  return { snap, store };
}
// 앞선 시드·단계 저장을 끝내고 비운다. 이후 저장은 시험한 호출만 일으킨다
async function settle(snap: MemoryRoomSnapshotStore) {
  await flush();
  await flush();
  snap.data.clear();
}
async function saved(snap: MemoryRoomSnapshotStore) {
  await flush();
  await flush();
  const json = snap.data.get(ROOM);
  expect(json).toBeDefined();
  return deserializeRoom(json!)!;
}

describe('선택 상태 저장(#75)', () => {
  it('메뉴를 고르면 저장되고, 다시 누르면 해제도 저장된다', async () => {
    const { snap, store } = setup('menu');
    const svc = new MenuService(store);
    store.getRoom(ROOM)!.menu = {
      availableMenus: [{ code: 'm1', label: '초밥' }],
      menuPerUserSelections: new Map(),
      maxMenusPerUser: 3,
    } as never;
    await settle(snap);
    svc.selectMenu(ROOM, 'u1', '초밥');
    let back = await saved(snap);
    expect(back.menu!.menuPerUserSelections.get('초밥')).toEqual(
      new Set(['u1']),
    );
    expect(back.menu!.availableMenus).toHaveLength(1);
    svc.selectMenu(ROOM, 'u1', '초밥');
    back = await saved(snap);
    expect(back.menu!.menuPerUserSelections.get('초밥')!.size).toBe(0);
  });

  it('제외 메뉴 선택·해제가 저장된다', async () => {
    const { snap, store } = setup('exclude-menu');
    const svc = new ExcludeMenuService(store);
    await settle(snap);
    svc.addUserExclusions(ROOM, 'u1', { code: 'm1', label: '국밥' } as never);
    let back = await saved(snap);
    expect(back.excludeMenu!.userExclusions.get('u1')!.has('m1')).toBe(true);
    svc.removeUserExclusions(ROOM, 'u1', {
      code: 'm1',
      label: '국밥',
    } as never);
    back = await saved(snap);
    expect(back.excludeMenu!.userExclusions.get('u1')!.size).toBe(0);
  });

  it('식당 선택이 저장된다', async () => {
    const { snap, store } = setup('restaurant');
    const svc = new RestaurantService(store);
    store.getRoom(ROOM)!.restaurant = {
      initialRestaurants: [{ id: 'r1', name: '초밥집', lat: 1, lng: 2 }],
      restaurantUserList: new Map(),
    };
    await settle(snap);
    svc.pickRestaurant(ROOM, 'u1', 'r1');
    const back = await saved(snap);
    expect(back.restaurant!.restaurantUserList.get('u1')).toBe('r1');
    expect(back.restaurant!.initialRestaurants).toHaveLength(1);
  });

  it('새 인스턴스가 저장된 메뉴 선택을 되살린다', async () => {
    const { snap, store } = setup('menu');
    const svc = new MenuService(store);
    store.getRoom(ROOM)!.menu = {
      availableMenus: [{ code: 'm1', label: '초밥' }],
      menuPerUserSelections: new Map(),
      maxMenusPerUser: 3,
    } as never;
    await settle(snap);
    svc.selectMenu(ROOM, 'u1', '초밥');
    svc.selectMenu(ROOM, 'u2', '초밥');
    await flush();
    await flush();
    const next = new RoomStoreService(logger, {} as never, snap);
    next.isInvitation = false;
    await next.onApplicationBootstrap();
    const room = next.getRoom(ROOM);
    expect(room?.stage).toBe('menu');
    expect(room!.menu!.menuPerUserSelections.get('초밥')).toEqual(
      new Set(['u1', 'u2']),
    );
  });
});
