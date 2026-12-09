import { RoomStoreService } from '../services/room.service';
import { serializeRoom } from './room-snapshot.codec';
import { MemoryRoomSnapshotStore } from './room-snapshot.store';

/**
 * 재시작 복원(기동 때 전체 복원, 실패하면 뒤에서 다시, 그 사이 방 하나씩 읽기, 미룬 나가기)의
 * 지금 동작을 적어 둔 고정 시험. 코드를 RoomRestorer 로 옮길 때 이 결과가 달라지지 않아야 한다.
 */
const logger = { log: () => {}, error: () => {}, warn: () => {} } as never;
const P = 'announcement:';

class RecordingStore extends MemoryRoomSnapshotStore {
  readonly loads: number[] = [];
  readonly calls: string[] = [];
  /** 있으면 전체 읽기가 부른 때의 값을 들고 이 약속이 풀릴 때까지 기다린다(느린 MGET) */
  hold?: Promise<void>;
  tryLoadAll(prefix: string) {
    this.loads.push(Date.now());
    this.calls.push(`loadAll ${this.failLoads > 0 ? 'fail' : 'ok'}`);
    const read = super.tryLoadAll(prefix);
    const hold = this.hold;
    if (!hold) return read;
    return hold.then(() => read) as ReturnType<
      MemoryRoomSnapshotStore['tryLoadAll']
    >;
  }
  get(roomId: string) {
    this.calls.push(`get ${roomId} ${this.failLoads > 0 ? 'fail' : 'ok'}`);
    return super.get(roomId);
  }
  async remove(roomId: string) {
    const ok = await super.remove(roomId);
    this.calls.push(`remove ${roomId} ${ok ? 'ok' : 'fail'}`);
    return ok;
  }
}

const seed = (s: RoomStoreService, id: string, users: string[]) =>
  s.seedFromAnnouncement(id, {
    participants: users.map((u) => ({ userId: u, userName: u })),
    recentMenu: [],
  } as never);

/** 앞 프로세스가 남긴 스냅샷을 만든다 */
function savedBy(snap: RecordingStore, build: (s: RoomStoreService) => void) {
  const a = new RoomStoreService(logger);
  build(a);
  for (const [id, room] of a.getAllRooms())
    snap.data.set(id, serializeRoom(room));
}

function make(snap: RecordingStore) {
  const s = new RoomStoreService(logger, snap, P);
  s.restoreRetryMs = 100;
  s.restoreRetryMaxMs = 250;
  return s;
}

describe('재시작 복원 고정 시험', () => {
  afterEach(() => jest.useRealTimers());

  it('기동 복원: 준비를 풀고, 마감을 유예만큼 늘리고, finish·옛 판은 지우고 더 새 판은 둔다', async () => {
    const snap = new RecordingStore();
    const now = Date.now();
    savedBy(snap, (a) => {
      seed(a, `${P}1`, ['1', '2']);
      a.setStage(`${P}1`, 'menu');
      a.updateParticipantReadyState(`${P}1`, '1', true);
      a.getRoom(`${P}1`)!.deadlineAt = now + 1000;
      seed(a, `${P}2`, ['3']);
      a.setStage(`${P}2`, 'finish');
      for (const id of [`${P}1`, `${P}2`]) {
        const t = a.getRoom(id)?.timeout;
        if (t) clearTimeout(t);
      }
    });
    snap.data.set(`${P}3`, JSON.stringify({ v: 1, room: { roomId: `${P}3` } }));
    snap.data.set(
      `${P}4`,
      JSON.stringify({ v: 99, room: { roomId: `${P}4` } }),
    );
    snap.data.set('invitation:5', 'x');

    const s = make(snap);
    s.stageRestoreGraceMs = 30_000;
    await s.onApplicationBootstrap();
    await new Promise((r) => setImmediate(r));

    expect(s.isRestoreUncertain()).toBe(false);
    expect([...s.getAllRooms().keys()]).toEqual([`${P}1`]);
    expect(s.getStage(`${P}1`)).toBe('menu');
    expect(s.getReadyUserIds(`${P}1`)).toEqual([]);
    const deadline = s.getRoom(`${P}1`)!.deadlineAt!;
    expect(deadline - Date.now()).toBeGreaterThan(29_000);
    expect(s.isFinished(`${P}2`, '3')).toBe(true);
    expect([...snap.data.keys()].sort()).toEqual(
      [`${P}1`, `${P}4`, 'invitation:5'].sort(),
    );
    expect(snap.calls.sort()).toEqual(
      ['loadAll ok', `remove ${P}2 ok`, `remove ${P}3 ok`].sort(),
    );
    await s.onModuleDestroy();
  });

  it('기동 복원이 실패하면 간격을 두 배씩(상한까지) 늘려 다시 하고, 성공하면 멈춘다', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const snap = new RecordingStore();
    savedBy(snap, (a) => seed(a, `${P}1`, ['1']));
    const s = make(snap);
    snap.failLoads = 4;
    const t0 = Date.now();
    await s.onApplicationBootstrap();
    expect(s.isRestoreUncertain()).toBe(true);
    // 복원이 불확실한 동안에는 오래된 방 정리를 하지 않는다
    expect(s.cleanupInactiveRooms(Date.now() + 365 * 24 * 3600_000)).toBe(0);
    await jest.advanceTimersByTimeAsync(2000);
    expect(snap.loads.map((t) => t - t0)).toEqual([0, 100, 300, 550, 800]);
    expect(s.isRestoreUncertain()).toBe(false);
    expect(s.getStage(`${P}1`)).toBe('waiting');
    await s.onModuleDestroy();
  });

  it('종료하면 복원 재시도 타이머를 지운다', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const snap = new RecordingStore();
    const s = make(snap);
    snap.failLoads = 1;
    await s.onApplicationBootstrap();
    await s.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(2000);
    expect(snap.loads).toHaveLength(1);
    expect(s.isRestoreUncertain()).toBe(true);
  });

  it('복원 불확실 중: 방 하나를 먼저 읽어 되살리고, 못 읽으면 unavailable, 없는 방은 ok', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const snap = new RecordingStore();
    savedBy(snap, (a) => {
      seed(a, `${P}1`, ['1', '2']);
      a.setStage(`${P}1`, 'date');
    });
    const s = make(snap);
    snap.failLoads = 1;
    await s.onApplicationBootstrap();

    snap.failLoads = 1;
    expect(await s.ensureRestored(`${P}1`)).toBe('unavailable');
    expect(s.getRoom(`${P}1`)).toBeUndefined();
    expect(await s.ensureRestored(`${P}1`)).toBe('ok');
    expect(s.getStage(`${P}1`)).toBe('date');
    expect(await s.ensureRestored(`${P}9`)).toBe('ok');
    expect(s.getRoom(`${P}9`)).toBeUndefined();
    expect(s.isRestoreUncertain()).toBe(true);
    // 이미 메모리에 있으면 키를 다시 읽지 않는다
    const before = snap.calls.length;
    expect(await s.ensureRestored(`${P}1`)).toBe('ok');
    expect(snap.calls.length).toBe(before);
    await s.onModuleDestroy();
  });

  it('복원 불확실 중 키를 못 읽은 나가기는 미뤘다가 전체 복원 때 적용한다', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const snap = new RecordingStore();
    savedBy(snap, (a) => seed(a, `${P}1`, ['1', '2', '3']));
    const s = make(snap);
    snap.failLoads = 1;
    await s.onApplicationBootstrap();
    snap.failLoads = 1;
    expect(await s.leaveRoomRestoring(`${P}1`, '3', false)).toBe('deferred');
    expect(s.getRoom(`${P}1`)).toBeUndefined();
    await jest.advanceTimersByTimeAsync(150);
    expect(s.isRestoreUncertain()).toBe(false);
    expect([...s.getParticipants(`${P}1`).keys()].sort()).toEqual(['1', '2']);
    await s.onModuleDestroy();
  });

  it('복원 불확실 중 해산·삭제한 방은 늦게 끝난 전체 복원이 되살리지 않는다', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const snap = new RecordingStore();
    savedBy(snap, (a) => {
      seed(a, `${P}1`, ['1', '2']);
      seed(a, `${P}2`, ['3', '4']);
      seed(a, `${P}3`, ['5', '6']);
    });
    const s = make(snap);
    snap.failLoads = 1;
    await s.onApplicationBootstrap();
    // 1: 키를 못 읽는 해산. 키 삭제도 실패해 키가 남는다
    snap.failLoads = 1;
    snap.failRemoves = 1;
    expect(await s.leaveRoomRestoring(`${P}1`, '1', true)).toBe('dissolved');
    // 2: 되살린 뒤 지움. 키 삭제가 실패해 키가 남는다
    expect(await s.ensureRestored(`${P}2`)).toBe('ok');
    snap.failRemoves = 1;
    expect(s.deleteRoom(`${P}2`)).toBe(true);
    // 3: 메모리에 없는 방의 해산 알림
    expect(s.leaveRoom(`${P}3`, '5', true)).toBe('noop');
    await jest.advanceTimersByTimeAsync(150);
    expect(s.isRestoreUncertain()).toBe(false);
    expect([...s.getAllRooms().keys()]).toEqual([]);
    expect(snap.calls.filter((c) => c.startsWith('remove')).sort()).toEqual(
      [`remove ${P}1 fail`, `remove ${P}2 fail`, `remove ${P}3 ok`].sort(),
    );
    await s.onModuleDestroy();
  });

  it('전체 복원이 읽는 동안 해산한 방은, 읽어 온 옛 값이 있어도 되살리지 않는다', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const snap = new RecordingStore();
    savedBy(snap, (a) => {
      seed(a, `${P}1`, ['1', '2']);
      seed(a, `${P}2`, ['3', '4']);
    });
    const s = make(snap);
    snap.failLoads = 1;
    await s.onApplicationBootstrap();
    let release!: () => void;
    snap.hold = new Promise<void>((r) => (release = r));
    await jest.advanceTimersByTimeAsync(100);
    expect(snap.loads).toHaveLength(2);
    // 읽기가 끝나기 전에 해산 알림(메모리에 없는 방). 키는 지워진다
    expect(s.leaveRoom(`${P}1`, '1', true)).toBe('noop');
    await jest.advanceTimersByTimeAsync(0);
    expect(snap.data.has(`${P}1`)).toBe(false);
    release();
    await jest.advanceTimersByTimeAsync(0);
    expect(s.isRestoreUncertain()).toBe(false);
    expect([...s.getAllRooms().keys()]).toEqual([`${P}2`]);
    await s.onModuleDestroy();
  });

  it('스냅샷 저장소가 없거나 접두어가 없으면 복원하지 않는다', async () => {
    const snap = new RecordingStore();
    savedBy(snap, (a) => seed(a, `${P}1`, ['1']));
    const noPrefix = new RoomStoreService(logger, snap);
    await noPrefix.onApplicationBootstrap();
    expect(noPrefix.getAllRooms().size).toBe(0);
    expect(await noPrefix.ensureRestored(`${P}1`)).toBe('ok');
    expect(snap.calls).toEqual([]);
    await noPrefix.onModuleDestroy();
  });
});
