import { Id } from 'src/domain/common/types';
import { RoomStore } from '../types/room.type';
import type { RoomSnapshotStore } from '../persistence/room-snapshot.store';
import { serializeRoom } from '../persistence/room-snapshot.codec';

/** 스냅샷 쓰기 설정. 방 저장소(RoomStoreService)의 공개 필드를 그대로 읽는다(시험이 바꾼다) */
export interface RoomSnapshotWriterSettings {
  /** 저장·삭제 실패 뒤 다시 시도하는 간격 */
  snapshotRetryMs: number;
  /** 바뀐 방을 모아 쓰기까지 기다리는 시간. 0 이면 같은 틱 안의 변경만 모은다 */
  snapshotFlushMs: number;
}

/** 스냅샷 쓰기가 방 저장소에 묻는 것 */
export interface RoomSnapshotWriterHost {
  /** 스냅샷 저장소. REDIS_URL 이 없으면 없거나 꺼져 있다 */
  snapshots(): RoomSnapshotStore | undefined;
  getRoom(roomId: Id): RoomStore | undefined;
  /** 종료 중이면 저장 실패가 재시도 타이머를 다시 만들지 않는다(재리뷰 R2-11) */
  isStopping(): boolean;
}

/**
 * 방 상태 스냅샷 쓰기. 바뀐 방을 표시해 두었다가 같은 틱의 변경을 모아 한 번에 저장하고,
 * 저장·삭제가 실패하면 간격을 두고 다시 한다(리뷰 S3·S8).
 * 다시 시도 타이머 하나를 가진다. 저장소의 onModuleDestroy 가 stopRetry 로 지운다.
 */
export class RoomSnapshotWriter {
  private readonly dirty = new Set<Id>();
  /** 지워야 하는데 Redis 삭제가 실패한 방. 다시 시도한다(리뷰 S3) */
  private readonly pendingRemovals = new Set<Id>();
  private retryTimer?: NodeJS.Timeout;
  private flushScheduled = false;
  private flushTimer?: NodeJS.Timeout;

  constructor(
    private readonly settings: RoomSnapshotWriterSettings,
    private readonly host: RoomSnapshotWriterHost,
  ) {}

  /** 지우려다 실패해 다시 시도할 방인지. 복원이 이 방을 되살리지 않게 본다 */
  isRemovalPending(roomId: Id): boolean {
    return this.pendingRemovals.has(roomId);
  }

  /** 같은 id 로 새 방이 생겼다. 옛 방 삭제가 밀려 있으면 취소한다(새 방 저장이 키를 덮는다) */
  cancelRemoval(roomId: Id): void {
    this.pendingRemovals.delete(roomId);
  }

  /** 방이 지워졌다. 아직 안 쓴 변경 표시를 버린다 */
  forget(roomId: Id): void {
    this.dirty.delete(roomId);
  }

  /** 종료: 다시 시도 타이머를 지운다 */
  stopRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  /** 종료: 밀린 삭제를 한 번만 더 한다(실패해도 다시 시도하지 않는다) */
  async removePending(): Promise<void> {
    await Promise.all(
      Array.from(this.pendingRemovals).map((id) => this.remove(id, false)),
    );
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.host.isStopping()) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      for (const id of Array.from(this.pendingRemovals))
        if (!this.host.getRoom(id)) void this.remove(id);
        else this.pendingRemovals.delete(id);
      void this.flush();
    }, this.settings.snapshotRetryMs);
    this.retryTimer.unref?.();
  }

  /** 스냅샷을 지운다. 실패하면 다시 시도 목록에 넣는다 */
  async remove(roomId: Id, retry = true): Promise<void> {
    const snapshots = this.host.snapshots();
    if (!snapshots?.enabled) return;
    const ok = await snapshots.remove(roomId);
    if (ok || this.host.getRoom(roomId)) {
      this.pendingRemovals.delete(roomId);
      return;
    }
    this.pendingRemovals.add(roomId);
    if (retry) this.scheduleRetry();
  }

  markDirty(roomId: Id): void {
    if (!this.host.snapshots()?.enabled || !this.host.getRoom(roomId)) return;
    this.dirty.add(roomId);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const ms = this.settings.snapshotFlushMs;
    if (ms <= 0) {
      setImmediate(() => void this.flush());
      return;
    }
    // 채팅·준비처럼 잦은 변경을 모아 방마다 한 번만 쓴다. 종료 때는 onModuleDestroy 가 바로 flush 한다
    this.flushTimer = setTimeout(() => void this.flush(), ms);
    this.flushTimer.unref?.();
  }

  async flush(): Promise<void> {
    this.flushScheduled = false;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const snapshots = this.host.snapshots();
    if (!snapshots?.enabled) return;
    const ids = Array.from(this.dirty);
    this.dirty.clear();
    await Promise.all(
      ids.map(async (id) => {
        const room = this.host.getRoom(id);
        if (!room) return;
        const ok = await snapshots.save(id, serializeRoom(room));
        if (!ok) {
          // 저장 실패: 다음 변경이 없어도 다시 쓴다(리뷰 S8)
          if (this.host.getRoom(id)) this.dirty.add(id);
          this.scheduleRetry();
        } else if (!this.host.getRoom(id)) {
          // 저장하는 동안 방이 지워졌다: 방금 쓴 키를 다시 지운다
          await this.remove(id);
        }
      }),
    );
  }
}
