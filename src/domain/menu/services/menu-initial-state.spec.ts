import { EventEmitter } from 'node:events';
import { MenuService } from './menu.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';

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

  it('약속 장소가 식당이면 메뉴판 첫 상태에 장소 참조·종류를 싣고 그 종류 메뉴를 먼저 올린다', async () => {
    const quiet = { log: () => {}, error: () => {}, warn: () => {} };
    const store = new RoomStoreService(quiet as never, {} as never);
    const roomId = 'announcement:9';
    store.ensureRoom(roomId);
    store.getFinalState(roomId)!.location = {
      id: 'c1',
      label: '장어',
      ref: { placeId: '31', query: '장어' },
      placeType: { key: 'eel', label: '장어' },
    };
    store.setStage(roomId, 'menu');
    const service = new MenuService(store);
    jest.spyOn(service, 'getMenuRecommendation').mockResolvedValue([]);
    const sent: Array<{ initialState: Record<string, unknown> }> = [];
    store
      .getEventEmitter()
      .on('initial-state-response', (p: (typeof sent)[number]) => {
        sent.push(p);
      });
    store
      .getEventEmitter()
      .emit('request-initial-state', { roomId, stage: 'menu' });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(1);
    // 식당 이름은 화면이 ref 로 찾는다. 서버는 카카오 이름을 갖고 있지 않다(#176)
    expect(sent[0].initialState.place).toEqual({
      ref: { placeId: '31', query: '장어' },
      placeLabel: '장어',
      label: '장어',
    });
    const menus = sent[0].initialState.availableMenus as Array<{
      label: string;
      fitsPlace?: boolean;
    }>;
    expect(menus.slice(0, 2).map((m) => m.label)).toEqual([
      '장어덮밥',
      '장어초밥',
    ]);
    expect(menus.every((m) => m.fitsPlace)).toBe(true); // 해물·생선으로 6개를 채움
  });

  it('참여자 중 알레르기를 등록한 사람이 있을 때만 allergyFiltered 를 싣는다(누군지는 안 보냄)', async () => {
    const quiet = { log: () => {}, error: () => {}, warn: () => {} };
    const run = async (allergies: string[]) => {
      const store = new RoomStoreService(quiet as never, {} as never);
      const roomId = 'announcement:10';
      store.ensureRoom(roomId);
      store.addParticipant(roomId, 'u1', '김민지');
      store.addParticipant(roomId, 'u2', '박서준');
      const room = store.getRoom(roomId)!;
      room.tastes = new Map();
      room.tastes.set('u2', {
        likes: ['90010001'],
        dislikes: [],
        allergies,
        customAllergies: [],
        customLikes: [],
        customDislikes: [],
      });
      store.setStage(roomId, 'menu');
      const service = new MenuService(store);
      jest.spyOn(service, 'getMenuRecommendation').mockResolvedValue([]);
      const sent: Array<{ initialState: Record<string, unknown> }> = [];
      store
        .getEventEmitter()
        .on('initial-state-response', (p: (typeof sent)[number]) => {
          sent.push(p);
        });
      store
        .getEventEmitter()
        .emit('request-initial-state', { roomId, stage: 'menu' });
      await new Promise((r) => setTimeout(r, 50));
      return sent[0].initialState;
    };
    const withAllergy = await run(['90020002']);
    expect(withAllergy.allergyFiltered).toBe(true);
    expect(JSON.stringify(withAllergy)).not.toContain('u2');
    expect((await run([])).allergyFiltered).toBe(false);
  });
});
