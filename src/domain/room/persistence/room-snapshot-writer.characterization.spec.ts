import { RoomStoreService } from '../services/room.service';
import { deserializeRoom } from './room-snapshot.codec';
import { MemoryRoomSnapshotStore } from './room-snapshot.store';

/**
 * 방 스냅샷 쓰기(모아 저장·실패 재시도·삭제·종료 때 마저 쓰기)의 지금 동작을 적어 둔 고정 시험.
 * 저장소에 간 save/remove 호출을 순서대로 모아 비교한다.
 * 코드를 RoomSnapshotWriter 로 옮길 때 이 기록이 달라지지 않아야 한다.
 */
const logger = { log: () => {}, error: () => {}, warn: () => {} } as never;
const tick = () => new Promise<void>((r) => setImmediate(r));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class RecordingStore extends MemoryRoomSnapshotStore {
  readonly calls: string[] = [];
  /** 있으면 save 가 이 약속이 풀릴 때까지 기다린다 */
  gate?: Promise<void>;
  async save(roomId: string, json: string) {
    const stage = deserializeRoom(json)?.stage;
    if (this.gate) await this.gate;
    const ok = await super.save(roomId, json);
    this.calls.push(`save ${roomId} ${stage} ${ok ? 'ok' : 'fail'}`);
    return ok;
  }
  async remove(roomId: string) {
    const ok = await super.remove(roomId);
    this.calls.push(`remove ${roomId} ${ok ? 'ok' : 'fail'}`);
    return ok;
  }
}

function make(snap: RecordingStore) {
  const s = new RoomStoreService(logger, snap, 'announcement:');
  s.snapshotRetryMs = 20;
  return s;
}

const seed = (s: RoomStoreService, id: string) =>
  s.seedFromAnnouncement(id, {
    participants: [
      { userId: '1', userName: 'a' },
      { userId: '2', userName: 'b' },
    ],
    recentMenu: [],
  } as never);

describe('방 스냅샷 쓰기 고정 시험', () => {
  it('같은 틱의 여러 변경은 방마다 한 번만 저장한다', async () => {
    const snap = new RecordingStore();
    const s = make(snap);
    seed(s, 'announcement:1');
    seed(s, 'announcement:2');
    s.setStage('announcement:1', 'location');
    s.setStage('announcement:1', 'location-vote');
    // 없는 방은 표시하지 않는다
    s.getEventEmitter().emit('final-state-response', {
      roomId: 'announcement:9',
    });
    await tick();
    s.getEventEmitter().emit('final-state-response', {
      roomId: 'announcement:2',
    });
    await tick();
    expect(snap.calls).toEqual([
      'save announcement:1 location-vote ok',
      'save announcement:2 waiting ok',
      'save announcement:2 waiting ok',
    ]);
    await s.onModuleDestroy();
  });

  it('snapshotFlushMs 안의 변경(다른 틱의 채팅 여러 개)은 방마다 한 번만 쓰고, 종료 때는 기다리지 않고 쓴다', async () => {
    const snap = new RecordingStore();
    const s = make(snap);
    s.snapshotFlushMs = 50;
    seed(s, 'announcement:1');
    for (let i = 0; i < 5; i++) {
      s.addChatMessage('announcement:1', {
        messageId: `m${i}`,
        roomId: 'announcement:1',
        user: { userId: '1' },
        text: 'hi',
        createdAt: new Date().toISOString(),
      });
      await tick();
    }
    expect(snap.calls).toEqual([]);
    await wait(80);
    expect(snap.calls).toEqual(['save announcement:1 waiting ok']);
    s.setStage('announcement:1', 'location');
    await s.onModuleDestroy();
    expect(snap.calls).toEqual([
      'save announcement:1 waiting ok',
      'save announcement:1 location ok',
    ]);
  });

  it('저장이 실패하면 다음 변경이 없어도 간격 뒤 다시 쓴다', async () => {
    const snap = new RecordingStore();
    const s = make(snap);
    snap.failSaves = 1;
    seed(s, 'announcement:1');
    await tick();
    await wait(60);
    expect(snap.calls).toEqual([
      'save announcement:1 waiting fail',
      'save announcement:1 waiting ok',
    ]);
    await s.onModuleDestroy();
  });

  it('삭제가 실패하면 간격 뒤 다시 지운다. 그 사이 같은 id 로 새 방이 생기면 지우지 않는다', async () => {
    const snap = new RecordingStore();
    const s = make(snap);
    seed(s, 'announcement:1');
    seed(s, 'announcement:2');
    await tick();
    snap.failRemoves = 2;
    s.deleteRoom('announcement:1');
    s.deleteRoom('announcement:2');
    await tick();
    seed(s, 'announcement:2');
    await tick();
    await wait(60);
    expect(snap.calls).toEqual([
      'save announcement:1 waiting ok',
      'save announcement:2 waiting ok',
      'remove announcement:1 fail',
      'remove announcement:2 fail',
      'save announcement:2 waiting ok',
      // 다시 시도할 때 새 방(announcement:2)은 삭제 목록에서 빼기만 한다
      'remove announcement:1 ok',
    ]);
    expect(snap.data.has('announcement:2')).toBe(true);
    await s.onModuleDestroy();
  });

  it('저장하는 동안 방이 지워지면 방금 쓴 키를 다시 지운다', async () => {
    const snap = new RecordingStore();
    const s = make(snap);
    let open!: () => void;
    snap.gate = new Promise<void>((r) => (open = r));
    seed(s, 'announcement:1');
    await tick();
    s.deleteRoom('announcement:1');
    open();
    snap.gate = undefined;
    await tick();
    await tick();
    expect(snap.calls).toEqual([
      'remove announcement:1 ok',
      'save announcement:1 waiting ok',
      'remove announcement:1 ok',
    ]);
    expect(snap.data.has('announcement:1')).toBe(false);
    await s.onModuleDestroy();
  });

  it('종료: 남은 변경을 쓰고, 밀린 삭제는 한 번만 하고, 재시도 타이머는 걸지 않는다', async () => {
    const snap = new RecordingStore();
    const s = make(snap);
    seed(s, 'announcement:1');
    seed(s, 'announcement:2');
    await tick();
    snap.failRemoves = 2;
    s.deleteRoom('announcement:2');
    await tick();
    s.setStage('announcement:1', 'location');
    snap.failSaves = 1;
    await s.onModuleDestroy();
    await wait(60);
    expect(snap.calls).toEqual([
      'save announcement:1 waiting ok',
      'save announcement:2 waiting ok',
      'remove announcement:2 fail',
      'save announcement:1 location fail',
      'remove announcement:2 fail',
      // 종료 전에 걸어 둔 setImmediate 저장이 한 번 더 돈다(실패한 방은 dirty 에 남아 있다)
      'save announcement:1 location ok',
    ]);
  });

  it('삭제가 밀린 id 로 새 방이 생기면 그 삭제를 취소해 종료 때 새 방 스냅샷을 지우지 않는다', async () => {
    const snap = new RecordingStore();
    const s = make(snap);
    seed(s, 'announcement:1');
    await tick();
    snap.failRemoves = 1;
    s.deleteRoom('announcement:1');
    await tick();
    seed(s, 'announcement:1');
    await tick();
    await s.onModuleDestroy();
    await wait(60);
    expect(snap.calls).toEqual([
      'save announcement:1 waiting ok',
      'remove announcement:1 fail',
      'save announcement:1 waiting ok',
    ]);
    expect(snap.data.has('announcement:1')).toBe(true);
  });
});
