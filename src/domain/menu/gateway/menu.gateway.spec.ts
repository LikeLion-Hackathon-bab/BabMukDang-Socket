import { MenuHandlers } from './menu.gateway';
import { MenuService } from '../services/menu.service';
import type { MenuStore } from '../types/menu.type';

describe('pick-menu', () => {
  function setup() {
    const selectMenu = jest.fn();
    const roomEmit = jest.fn();
    const handlers = new MenuHandlers(
      { log: jest.fn(), debug: jest.fn() } as never,
      {
        getMenus: () => [{ code: '01015003', label: '소고기국밥' }],
        selectMenu,
        exceedsPickLimit: () => false,
        getAllUserSelectionsSerialized: () => [],
      } as never,
    );
    handlers.server = { to: () => ({ emit: roomEmit }) } as never;
    const emit = jest.fn();
    const pick = (menuId: string) =>
      handlers.handlePickMenu({ emit } as never, { menuId }, 'announcement:1', {
        userId: '2',
        username: 'b',
      } as never);
    return { selectMenu, roomEmit, emit, pick };
  }

  it('메뉴판에 있는 메뉴는 표로 받고 방에 알린다', () => {
    const { selectMenu, roomEmit, emit, pick } = setup();
    pick('소고기국밥');
    expect(selectMenu).toHaveBeenCalledWith(
      'announcement:1',
      '2',
      '소고기국밥',
    );
    expect(roomEmit).toHaveBeenCalledWith('menu-pick-updated', []);
    expect(emit).not.toHaveBeenCalled();
  });

  it('메뉴 코드로 보낸 표는 집계되지 않으므로 받지 않는다', () => {
    const { selectMenu, emit, pick } = setup();
    pick('01015003');
    expect(selectMenu).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(
      'action-rejected',
      expect.objectContaining({ reason: 'invalid' }),
    );
  });

  it('메뉴판에 없는 메뉴는 받지 않고 보낸 사람에게만 알린다', () => {
    const { selectMenu, roomEmit, emit, pick } = setup();
    pick('삼선볶음밥');
    expect(selectMenu).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('action-rejected', {
      reason: 'invalid',
      stage: 'menu',
      message: expect.any(String),
    });
  });
});

describe('pick-menu 한 사람 3개 상한', () => {
  const labels = ['초밥', '국밥', '쌀국수', '돈가스', '짬뽕'];
  function setup() {
    const menu: MenuStore = {
      availableMenus: labels.map((label, i) => ({ code: `c${i}`, label })),
      menuPerUserSelections: new Map(),
      maxMenusPerUser: 3,
    };
    const room = { stage: 'menu', menu };
    const service = new MenuService({
      getEventEmitter: () => ({ on: jest.fn() }),
      getRoom: () => room,
      bump: jest.fn(),
    } as never);
    // 스냅샷 저장은 이 시험과 상관없다
    jest
      .spyOn(service as unknown as { bumpVersion: () => void }, 'bumpVersion')
      .mockImplementation(() => {});
    const handlers = new MenuHandlers(
      { log: jest.fn(), debug: jest.fn() } as never,
      service,
    );
    const roomEmit = jest.fn();
    handlers.server = { to: () => ({ emit: roomEmit }) } as never;
    const emit = jest.fn();
    const pick = (menuId: string, userId = '1') =>
      handlers.handlePickMenu({ emit } as never, { menuId }, 'announcement:1', {
        userId,
        username: '김민준',
      } as never);
    const mine = (userId = '1') =>
      labels.filter((l) => menu.menuPerUserSelections.get(l)?.has(userId));
    return { service, emit, roomEmit, pick, mine };
  }

  it('4번째 메뉴는 받지 않고 보낸 사람에게만 알린다', () => {
    const t = setup();
    ['초밥', '국밥', '쌀국수'].forEach((l) => t.pick(l));
    expect(t.emit).not.toHaveBeenCalled();
    t.roomEmit.mockClear();
    t.pick('돈가스');
    expect(t.mine()).toEqual(['초밥', '국밥', '쌀국수']);
    expect(t.roomEmit).not.toHaveBeenCalled();
    expect(t.emit).toHaveBeenCalledWith('action-rejected', {
      reason: 'menu-limit',
      stage: 'menu',
      message: '메뉴는 3개까지 고를 수 있어요.',
    });
  });

  it('고른 메뉴를 다시 누르면(취소) 3개여도 되고, 그 뒤 다른 메뉴를 고를 수 있다', () => {
    const t = setup();
    ['초밥', '국밥', '쌀국수'].forEach((l) => t.pick(l));
    t.pick('국밥');
    expect(t.emit).not.toHaveBeenCalled();
    expect(t.mine()).toEqual(['초밥', '쌀국수']);
    t.pick('돈가스');
    expect(t.mine()).toEqual(['초밥', '쌀국수', '돈가스']);
    expect(t.emit).not.toHaveBeenCalled();
  });

  it('상한은 사람마다 따로 센다', () => {
    const t = setup();
    ['초밥', '국밥', '쌀국수'].forEach((l) => t.pick(l, '1'));
    ['초밥', '국밥', '쌀국수'].forEach((l) => t.pick(l, '2'));
    expect(t.mine('2')).toEqual(['초밥', '국밥', '쌀국수']);
    expect(t.emit).not.toHaveBeenCalled();
  });

  it('서비스도 상한을 넘는 새 선택은 바꾸지 않는다', () => {
    const t = setup();
    ['초밥', '국밥', '쌀국수'].forEach((l) => t.pick(l));
    expect(t.service.selectMenu('announcement:1', '1', '짬뽕')).toBe(false);
    expect(t.service.countUserPicks('announcement:1', '1')).toBe(3);
  });
});
