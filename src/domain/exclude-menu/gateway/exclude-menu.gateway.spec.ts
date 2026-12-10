import { ExcludeMenuHandlers } from './exclude-menu.gateway';

describe('exclude-menu', () => {
  function setup() {
    const addUserExclusions = jest.fn();
    const roomEmit = jest.fn();
    const recentMenu = new Map([
      ['1', [{ code: '01015003', label: '소고기국밥' }]],
      ['2', [{ code: '02011027', label: '자장면' }]],
    ]);
    const handlers = new ExcludeMenuHandlers(
      { log: jest.fn(), debug: jest.fn() } as never,
      {
        roomStore: { getRoom: () => ({ recentMenu }) },
        addUserExclusions,
        getAllUserExclusionsSerialized: () => [],
      } as never,
    );
    handlers.server = { to: () => ({ emit: roomEmit }) } as never;
    const emit = jest.fn();
    const exclude = (code: string, label: string) =>
      handlers.handleExcludeMenu(
        { emit } as never,
        { code, label },
        'announcement:1',
        { userId: '2', username: 'b' } as never,
      );
    return { addUserExclusions, roomEmit, emit, exclude };
  }

  it('다른 참여자의 최근 메뉴도 제외할 수 있고 서버가 가진 이름으로 저장한다', () => {
    const { addUserExclusions, roomEmit, emit, exclude } = setup();
    exclude('01015003', '<b>바꾼 이름</b>');
    expect(addUserExclusions).toHaveBeenCalledWith('announcement:1', '2', {
      code: '01015003',
      label: '소고기국밥',
    });
    expect(roomEmit).toHaveBeenCalledWith('menu-exclusion-updated', []);
    expect(emit).not.toHaveBeenCalled();
  });

  it('최근 메뉴에 없는 코드는 받지 않고 보낸 사람에게만 알린다', () => {
    const { addUserExclusions, roomEmit, emit, exclude } = setup();
    exclude('99999999', '없는 메뉴');
    expect(addUserExclusions).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('action-rejected', {
      reason: 'invalid',
      stage: 'exclude-menu',
      message: expect.any(String),
    });
  });
});
