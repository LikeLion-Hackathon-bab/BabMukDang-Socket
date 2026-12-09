import { Id } from 'src/domain/common/types';
import { RoomStore } from '../types/room.type';
import type { RoomSnapshotStore } from '../persistence/room-snapshot.store';
import {
  deserializeRoom,
  isNewerSnapshot,
} from '../persistence/room-snapshot.codec';
import type { RoomSnapshotWriter } from './room-snapshot.writer';
import type { DissolveReason } from './room.service';

/** 복원 설정. 방 저장소(RoomStoreService)의 공개 필드를 그대로 읽는다(시험이 바꾼다) */
export interface RoomRestorerSettings {
  /** 전체 복원 재시도 간격(처음). 실패할 때마다 두 배, 최대 restoreRetryMaxMs(FU-14) */
  restoreRetryMs: number;
  restoreRetryMaxMs: number;
  /** 되살린 방의 마감이 이보다 가까우면 이만큼으로 늘린다(들어와서 볼 시간) */
  stageRestoreGraceMs: number;
}

type LeaveResult = 'left' | 'dissolved' | 'noop';

/** 복원이 방 저장소에 묻고 시키는 것 */
export interface RoomRestorerHost {
  log(message: string): void;
  /** 스냅샷 저장소. REDIS_URL 이 없으면 없거나 꺼져 있다 */
  snapshots(): RoomSnapshotStore | undefined;
  /** 이 저장소의 방 id 접두어. 없으면 복원하지 않는다 */
  prefix(): string | undefined;
  writer(): RoomSnapshotWriter;
  hasRoom(roomId: Id): boolean;
  putRoom(room: RoomStore): void;
  /** 되살린 방의 마감 타이머를 남은 시간으로 다시 건다 */
  scheduleDeadline(room: RoomStore, ms: number): void;
  markFinished(roomId: Id, members: Iterable<string>): void;
  leaveRoom(
    roomId: Id,
    userId: string,
    dissolve: boolean,
    reason?: DissolveReason,
  ): LeaveResult;
  isStopping(): boolean;
}

/**
 * 재시작 때 스냅샷에서 방을 되살린다.
 * 기동 때 전체 복원이 실패하면 '복원 불확실' 상태로 두고 뒤에서 간격을 늘려 가며 다시 한다(리뷰 S3-(4)).
 * 그동안 오는 시드·나가기·연결은 그 방 키를 먼저 읽고(FU-4), 못 읽은 나가기는 미뤘다가 되살릴 때 적용한다(FU-6).
 * 그동안 지운 방은 늦게 끝난 전체 복원이 되살리지 않는다(FU-5).
 * 재시도 타이머 하나를 가진다. 저장소의 onModuleDestroy 가 stop 으로 지운다.
 */
export class RoomRestorer {
  private uncertain = false;
  private timer?: NodeJS.Timeout;
  private delay = 0;
  /** 복원 불확실 동안 지운 방. 늦게 끝난 전체 복원(MGET)이 되살리지 않게 한다(후속 리뷰 FU-5) */
  private readonly deletedDuringRestore = new Set<Id>();
  /** 복원 불확실 동안 키를 읽지 못해 미룬 나가기. 방을 되살릴 때 적용한다(FU-6) */
  private readonly pendingLeaves = new Map<
    Id,
    Array<{ userId: string; dissolve: boolean; reason?: DissolveReason }>
  >();

  constructor(
    private readonly settings: RoomRestorerSettings,
    private readonly host: RoomRestorerHost,
  ) {}

  /** 전체 복원이 아직 끝나지 않았는지 */
  isUncertain(): boolean {
    return this.uncertain;
  }

  /** 앱이 연결을 받기 전에(listen 전) 저장된 방 상태를 되살린다 */
  async restoreAll(): Promise<void> {
    const snapshots = this.host.snapshots();
    const prefix = this.host.prefix();
    if (!snapshots?.enabled || !prefix) return;
    const saved = await snapshots.tryLoadAll(prefix);
    if (!saved) {
      this.uncertain = true;
      this.scheduleRetry();
      return;
    }
    this.restoreEntries(saved, prefix);
  }

  /** 방을 지웠다. 복원 불확실 중이면 늦은 전체 복원이 되살리지 않게 적어 둔다 */
  noteDeleted(roomId: Id): void {
    if (this.uncertain) this.deletedDuringRestore.add(roomId);
  }

  /** 종료: 재시도 타이머를 지운다 */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * 전체 복원이 아직이면 이 방의 키를 먼저 읽어 되살린다. 시드·나가기·연결 전에 부른다.
   * 키를 읽지 못하면 'unavailable': 호출한 쪽은 새 방을 만들지 말고 나중에 다시 하게 한다(FU-4).
   */
  async ensureRestored(roomId: Id): Promise<'ok' | 'unavailable'> {
    if (!this.uncertain || this.host.hasRoom(roomId)) return 'ok';
    const snapshots = this.host.snapshots();
    if (!snapshots?.enabled) return 'ok';
    if (this.deletedDuringRestore.has(roomId)) return 'ok';
    const json = await snapshots.get(roomId);
    if (json === undefined) return 'unavailable';
    if (typeof json === 'string') {
      const r = this.restoreSnapshot(roomId, json);
      if (r === 'restored')
        this.host.log(`Restored room ${roomId} on demand (restore pending)`);
    }
    return 'ok';
  }

  /**
   * 나가기 알림. 복원 불확실 중 키를 읽지 못하면 미뤄 두고 'deferred'(FU-6).
   * 해산이면 키 삭제와 함께 복원이 되살리지 않게 표시한다.
   */
  async leave(
    roomId: Id,
    userId: string,
    dissolve: boolean,
    reason: DissolveReason,
  ): Promise<LeaveResult | 'deferred'> {
    if ((await this.ensureRestored(roomId)) === 'unavailable') {
      if (dissolve) {
        this.deletedDuringRestore.add(roomId);
        void this.host.writer().remove(roomId);
        return 'dissolved';
      }
      const list = this.pendingLeaves.get(roomId) ?? [];
      list.push({ userId, dissolve, reason });
      this.pendingLeaves.set(roomId, list);
      return 'deferred';
    }
    return this.host.leaveRoom(roomId, userId, dissolve, reason);
  }

  private restoreEntries(saved: Array<[string, string]>, prefix: string) {
    let restored = 0;
    for (const [roomId, json] of saved)
      if (this.restoreSnapshot(roomId, json) === 'restored') restored++;
    if (restored > 0)
      this.host.log(`Restored ${restored} room(s) from snapshot (${prefix})`);
  }

  /** 스냅샷 하나를 메모리로 되살린다. 이미 있는 방·지우는 중인 방은 건드리지 않는다 */
  private restoreSnapshot(
    roomId: Id,
    json: string,
  ): 'restored' | 'finished' | 'skipped' {
    const writer = this.host.writer();
    if (
      this.host.hasRoom(roomId) ||
      writer.isRemovalPending(roomId) ||
      this.deletedDuringRestore.has(roomId)
    )
      return 'skipped';
    const room = deserializeRoom(json);
    if (!room || room.roomId !== roomId) {
      // 옛 판(카카오 장소 이름·좌표를 담던 v1, #176)은 되살리지 않고 지운다.
      // 더 새 판 스냅샷은 되돌린 배포라서 지우지 않는다(다시 앞으로 배포하면 방이 살아난다)
      if (!room && !isNewerSnapshot(json)) void writer.remove(roomId);
      return 'skipped';
    }
    // finish 는 Spring 저장이 끝난 방이다. 지우다 실패해 남은 것이므로 되살리지 않는다(리뷰 S3)
    if (room.stage === 'finish') {
      this.host.markFinished(roomId, room.participants.keys());
      void writer.remove(roomId);
      return 'finished';
    }
    // 준비 카운트다운 타이머는 프로세스와 함께 사라졌다.
    // 클라이언트도 재연결 시 stage-changed 를 받아 준비를 해제하므로 서버도 맞춘다.
    for (const p of room.participants.values()) p.ready = false;
    this.host.putRoom(room);
    // 마감 타이머도 프로세스와 함께 사라졌다. 남은 시간으로 다시 건다(너무 짧으면 조금 늘린다)
    if (room.deadlineAt !== undefined) {
      const left = Math.max(
        room.deadlineAt - Date.now(),
        this.settings.stageRestoreGraceMs,
      );
      room.deadlineAt = Date.now() + left;
      this.host.scheduleDeadline(room, left);
    }
    // 키를 못 읽어 미뤄 둔 나가기를 이제 적용한다(FU-6)
    const leaves = this.pendingLeaves.get(roomId);
    this.pendingLeaves.delete(roomId);
    for (const l of leaves ?? [])
      this.host.leaveRoom(roomId, l.userId, l.dissolve, l.reason);
    return this.host.hasRoom(roomId) ? 'restored' : 'skipped';
  }

  private scheduleRetry(): void {
    if (this.timer || this.host.isStopping()) return;
    this.delay = this.delay
      ? Math.min(this.delay * 2, this.settings.restoreRetryMaxMs)
      : this.settings.restoreRetryMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.retry();
    }, this.delay);
    this.timer.unref?.();
  }

  private async retry(): Promise<void> {
    const snapshots = this.host.snapshots();
    const prefix = this.host.prefix();
    if (!this.uncertain || !prefix || !snapshots?.enabled) return;
    const saved = await snapshots.tryLoadAll(prefix);
    if (!saved) return this.scheduleRetry();
    this.restoreEntries(saved, prefix);
    this.uncertain = false;
    this.delay = 0;
    this.deletedDuringRestore.clear();
    // 스냅샷이 없던 방의 미룬 나가기는 할 일이 없다
    this.pendingLeaves.clear();
  }
}
