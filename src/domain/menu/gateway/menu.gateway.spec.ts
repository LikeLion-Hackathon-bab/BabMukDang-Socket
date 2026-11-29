import { MenuHandlers } from './menu.gateway';

describe('pick-menu', () => {
  function setup() {
    const selectMenu = jest.fn();
    const roomEmit = jest.fn();
    const handlers = new MenuHandlers(
      { log: jest.fn() } as never,
      {
        getMenus: () => [{ code: '01015003', label: '소고기국밥' }],
        selectMenu,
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
