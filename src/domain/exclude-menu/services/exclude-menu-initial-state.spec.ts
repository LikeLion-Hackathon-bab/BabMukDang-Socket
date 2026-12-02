import { EventEmitter } from 'node:events';
import { ExcludeMenuService } from './exclude-menu.service';
import type { RoomStoreService } from 'src/domain/room/services/room.service';

const m = (code: string) => ({ code, label: code });

describe('ExcludeMenuService request-initial-state', () => {
  it('다시 들어온 사람에게 사람마다 자기가 뺀 메뉴를 함께 보낸다', () => {
    const emitter = new EventEmitter();
    const room = {
      stage: 'exclude-menu',
      recentMenu: new Map([
        ['1', [m('A')]],
        ['2', [m('B'), m('C')]],
      ]),
      excludeMenu: {
        userExclusions: new Map([['1', new Map([['B', m('B')]])]]),
        maxExclusionsPerUser: 5,
      },
    };
    const store = {
      getEventEmitter: () => emitter,
      getRoom: () => room,
    } as unknown as RoomStoreService;
    new ExcludeMenuService(store);
    const sent = jest.fn();
    emitter.on('initial-state-response', sent);
    emitter.emit('request-initial-state', {
      roomId: 'r1',
      stage: 'exclude-menu',
      target: 's1',
    });
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'exclude-menu',
        initialState: [
          { userId: '1', menuList: [m('A')], excludedMenuList: [m('B')] },
          { userId: '2', menuList: [m('B'), m('C')], excludedMenuList: [] },
        ],
      }),
    );
  });
});
