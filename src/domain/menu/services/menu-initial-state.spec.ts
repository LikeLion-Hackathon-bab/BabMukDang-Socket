import { EventEmitter } from 'node:events';
import { MenuService } from './menu.service';
import type { RoomStoreService } from 'src/domain/room/services/room.service';

describe('MenuService request-initial-state', () => {
  it('메뉴판 준비가 실패해도 처리되지 않은 거부를 남기지 않고 로그를 쓴다', async () => {
    const emitter = new EventEmitter();
    const room = { stage: 'menu' };
    const store = {
      getEventEmitter: () => emitter,
      getRoom: () => room,
    } as unknown as RoomStoreService;
    const service = new MenuService(store);
    jest.spyOn(service, 'initializeStep').mockRejectedValue(new Error('boom'));
    const error = jest
      .spyOn(
        (service as unknown as { logger: { error: (m: string) => void } })
          .logger,
        'error',
      )
      .mockImplementation(() => undefined);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      emitter.emit('request-initial-state', { roomId: 'r1', stage: 'menu' });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(error).toHaveBeenCalledWith(expect.stringContaining('boom'));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
