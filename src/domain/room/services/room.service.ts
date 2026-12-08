import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { EventEmitter } from 'events';
import { ChatMessage } from 'src/domain/chat/types/chat.type';
import { ExtendedParticipant } from '../types/room.type';
import type {
  MemberTaste,
  MenuRecommendation,
} from 'src/domain/menu/types/menu.type';
import { Id } from 'src/domain/common/types';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { FinalState, RoomStore } from '../types/room.type';
import {
  AnnouncementStage,
  InvitationStage,
} from 'src/domain/common/types/stage';
import { ServerService } from './server.service';
import { clearUndecidedFinal } from './stage-outcome';
import {
  AnnouncementRequestDto,
  InvitationRequestDto,
} from 'src/domain/room/dto/server';
import {
  ROOM_SNAPSHOT_STORE,
  type RoomSnapshotStore,
} from '../persistence/room-snapshot.store';
import {
  deserializeRoom,
  isNewerSnapshot,
  serializeRoom,
} from '../persistence/room-snapshot.codec';
/** 초대 시드의 참가자 이름. Spring 은 userName 으로 보낸다(예전 형식 username 도 받는다) */
/** 재조율로 돌아갈 수 있는 단계 */
export const RECOORDINATE_TARGETS: readonly string[] = [
  'date',
  'location-vote',
  'exclude-menu',
  'menu',
];

/** 단계마다 기본 마감 시간(초). 고르거나 검색하는 단계는 길게, 누르기만 하는 투표는 짧게 */
export const STAGE_TIMER_DEFAULT_SECONDS: Record<string, number> = {
  date: 60,
  time: 45,
  location: 90,
  'location-vote': 45,
  'exclude-menu': 45,
  menu: 45,
  restaurant: 90,
};
/** 표에 없는 단계의 기본 마감 시간(초) */
const STAGE_TIMER_FALLBACK_SECONDS = 60;

/** 값이 없거나 비었으면 undefined, 있으면 ms */
function envSecondsOrUndefined(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : undefined;
}

/** 환경 변수의 초. 숫자가 아니거나 음수면 기본값 */
function envSeconds(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const nameOf = (p: { username?: string; userName?: string }): string =>
  p.userName ?? p.username ?? '';

/** 방이 닫힌 까닭(room-dissolved 의 reason). */
export type DissolveReason = 'participant-left' | 'announcement-canceled';

/** 쿼리 문자열을 아는 까닭으로 바꾼다. 모르는 값은 기본값(참여자 나감). */
export function toDissolveReason(value: unknown): DissolveReason {
  return value === 'announcement-canceled' ? value : 'participant-left';
}

/**
 * 전원 준비 뒤 다음 단계로 넘어가기까지 기다리는 시간(ms).
 * 그사이 준비를 풀면 넘어가지 않는다. 화면의 'n초 후 이동'과 같은 값이어야 한다(Client READY_COUNTDOWN_SEC).
 */
export const READY_COUNTDOWN_MS = 2000;

/** namespace 모듈이 방 저장소에 주는 스냅샷 키 접두어 토큰 */
export const ROOM_NAMESPACE_PREFIX = 'ROOM_NAMESPACE_PREFIX';
export type RoomNamespacePrefix = 'announcement:' | 'invitation:';

@Injectable()
export class RoomStoreService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly rooms: Map<Id, RoomStore> = new Map();
  private readonly eventEmitter: EventEmitter = new EventEmitter();
  /** 단계 전이(특히 Spring 저장 대기) 중인 방. 같은 완료가 겹쳐 와도 한 번만 처리 */
  private readonly transitioning = new Set<Id>();
  private readonly dirty = new Set<Id>();
  /** 지워야 하는데 Redis 삭제가 실패한 방. 다시 시도한다(리뷰 S3) */
  private readonly pendingRemovals = new Set<Id>();
  private retryTimer?: NodeJS.Timeout;
  private flushScheduled = false;
  /** 종료 중이면 저장 실패가 재시도 타이머를 다시 만들지 않는다(재리뷰 R2-11) */
  private destroying = false;
  /** 저장·삭제 실패 뒤 다시 시도하는 간격 */
  snapshotRetryMs = 2000;
  /**
   * 종료할 때 Spring 결과 저장 중인 방을 기다리는 최대 시간. 저장이 끝난 뒤 상태를 스냅샷에 남겨야
   * 다시 떴을 때 이미 확정된 방이 앞 단계로 돌아가지 않는다. 저장 요청은 5초 제한 + 1번 재시도(최대 약 10초)라 11초.
   * 공고·초대 두 서비스가 차례로 기다리므로 서버 compose 의 socket 종료 대기(stop_grace_period 30s)가 그 합보다 길어야 한다.
   */
  shutdownWaitMs = 11_000;
  /**
   * 기동 때 전체 복원(loadAll)이 실패했는지. 그동안 오는 시드·나가기·연결은 해당 방 키를
   * 먼저 읽어 확인하고, 뒤에서 전체 복원을 다시 시도한다(리뷰 S3-(4)).
   */
  private restoreUncertain = false;
  private restoreTimer?: NodeJS.Timeout;
  /** 전체 복원 재시도 간격(처음). 실패할 때마다 두 배, 최대 restoreRetryMaxMs(FU-14) */
  restoreRetryMs = 5000;
  restoreRetryMaxMs = 60_000;
  private restoreDelay = 0;
  /**
   * 복원 불확실 동안 지운 방. 늦게 끝난 전체 복원(MGET)이 되살리지 않게 한다(후속 리뷰 FU-5)
   */
  private readonly deletedDuringRestore = new Set<Id>();
  /** 복원 불확실 동안 키를 읽지 못해 미룬 나가기. 방을 되살릴 때 적용한다(FU-6) */
  private readonly pendingLeaves = new Map<
    Id,
    Array<{ userId: string; dissolve: boolean; reason?: DissolveReason }>
  >();
  /**
   * 끝난 방(finish 도달 뒤 지움, 재시작 때 finish 스냅샷 버림). 재접속이 Forbidden 대신
   * 'room-finished' 이유를 받아 결과 화면으로 갈 수 있게 한다(재리뷰 R2-6). 메모리에만 둔다.
   */
  private readonly finishedRooms = new Map<
    Id,
    { at: number; members: Set<string> }
  >();
  finishedTtlMs = 24 * 3600 * 1000;
  /**
   * 나가기 알림 뒤 이 시간 안에 온 시드는 나간 사람을 다시 넣지 않는다(재리뷰 R2-5).
   * 입장 API 가 DB 를 읽은 직후 그 사람이 나가면, 늦게 도착한 권위 시드가 옛 명단을 담고 있다.
   */
  departedWindowMs = 10_000;
  /** 방별 지금 연결된 소켓 수와 마지막 연결·끊김 시각(메모리만, 스냅샷에 넣지 않는다) */
  private readonly connections = new Map<Id, number>();
  private readonly lastSeen = new Map<Id, number>();
  private sweepTimer?: NodeJS.Timeout;
  /** 끝난 방(finish, 저장 완료)을 아무도 안 보고 있으면 지우기까지 */
  finishedIdleMs = Number(process.env.ROOM_FINISHED_IDLE_MS) || 10 * 60_000;
  /**
   * 진행 중인 방을 아무도 안 보고 있으면 지우기까지. 다시 들어올 사람이 있어 길게 둔다.
   * 기본은 스냅샷 보관 기간(ROOM_SNAPSHOT_TTL_SECONDS, 3일)과 같다. 더 길면 재시작 때 사라질 방이 메모리에만 남는다
   */
  activeIdleMs =
    Number(process.env.ROOM_IDLE_MS) ||
    (Number(process.env.ROOM_SNAPSHOT_TTL_SECONDS) || 3 * 24 * 3600) * 1000;
  sweepIntervalMs = 60_000;
  /**
   * 단계 마감 타이머 길이를 모든 단계에 똑같이 덮어쓴다(서버 기준). 0 이면 끈다.
   * 비워 두면 단계마다 STAGE_TIMER_DEFAULT_SECONDS 를 쓴다.
   * 대기(waiting)·완료(finish)에는 걸지 않는다. 대기는 아직 안 들어온 친구가 있을 수 있어 전원 준비로만 시작한다.
   */
  stageTimerMs: number | undefined = envSecondsOrUndefined(
    'ROOM_STAGE_TIMER_SECONDS',
  );
  /** 연장 한 번에 늘리는 시간 */
  stageExtendMs = envSeconds('ROOM_STAGE_EXTEND_SECONDS', 30) * 1000;
  /** 한 단계에서 방 전체가 연장할 수 있는 횟수 */
  stageExtendMax = Math.floor(envSeconds('ROOM_STAGE_EXTEND_MAX', 3));
  /** 한 단계에서 한 사람이 연장할 수 있는 횟수. 한 사람이 방 한도를 혼자 다 쓰지 못하게 한다 */
  stageExtendPerUser = Math.floor(envSeconds('ROOM_STAGE_EXTEND_PER_USER', 2));
  /** 이 시간 안에 또 온 연장은 받지 않는다. 두 사람이 동시에 눌러 두 번 늘어나는 것을 막는다 */
  stageExtendGapMs = 2000;
  /** 한 명만 남았을 때 줄이는 남은 시간. 0 이면 줄이지 않는다 */
  stageLastOneMs = envSeconds('ROOM_STAGE_LAST_ONE_SECONDS', 30) * 1000;
  /**
   * 마지막(식당) 단계가 마감되면 한 번 더 주는 유예(C-02). 유예가 끝나면 절반 이상 준비했을 때
   * 준비한 사람 기준으로 정한다. 0 이면 예전처럼 멈추고 기다린다.
   */
  lastStageGraceMs = envSeconds('ROOM_LAST_STAGE_GRACE_SECONDS', 60) * 1000;
  /** '한 명만 남음' 줄이기는 이 인원 이상인 방에서만 한다(2명 방에서 한 명 준비는 절반이라 재촉이 된다) */
  stageLastOneMinPeople = 3;
  /** 재시작으로 되살린 방의 마감이 이보다 가까우면 이만큼으로 늘린다(들어와서 볼 시간) */
  stageRestoreGraceMs = 30_000;
  /** 재조율(앞 단계로 돌아가기)은 방마다 이 횟수까지 */
  recoordinateMax = envSeconds('ROOM_RECOORDINATE_MAX', 3);
  /** 한 사람이 쓸 수 있는 다시 고르기 횟수. 한 사람이 방 한도를 혼자 다 쓰지 못하게 한다 */
  recoordinatePerUser = envSeconds('ROOM_RECOORDINATE_PER_USER', 1);
  /** AI 메뉴 다시 추천받기는 방마다 이 횟수까지(#155) */
  menuRerollMax = envSeconds('ROOM_MENU_REROLL_MAX', 2);
  /** 방별 마감 타이머 핸들(메모리만) */
  private readonly stageTimers = new Map<Id, NodeJS.Timeout>();

  constructor(
    private readonly logger: WsLogger,
    private readonly serverService: ServerService,
    @Optional()
    @Inject(ROOM_SNAPSHOT_STORE)
    private readonly snapshots?: RoomSnapshotStore,
    /** 이 저장소의 방 id 접두어. namespace 모듈이 넣는다. 없으면 재시작 때 스냅샷을 복원하지 않는다 */
    @Optional()
    @Inject(ROOM_NAMESPACE_PREFIX)
    readonly namespacePrefix?: RoomNamespacePrefix,
  ) {
    // 단계별 최종값은 bump 없이 final 에 기록되므로 응답 시점에도 저장한다
    this.eventEmitter.on('final-state-response', ({ roomId }: { roomId: Id }) =>
      this.markDirty(roomId),
    );
  }

  // ===== 스냅샷 영속화 =====

  /** 앱이 연결을 받기 전에(listen 전) 저장된 방 상태를 되살린다 */
  async onApplicationBootstrap(): Promise<void> {
    this.startSweep();
    const prefix = this.namespacePrefix;
    if (!this.snapshots?.enabled || !prefix) return;
    const saved = await this.snapshots.tryLoadAll(prefix);
    if (!saved) {
      this.restoreUncertain = true;
      this.scheduleRestoreRetry();
      return;
    }
    this.restoreEntries(saved, prefix);
  }

  private restoreEntries(saved: Array<[string, string]>, prefix: string) {
    let restored = 0;
    for (const [roomId, json] of saved)
      if (this.restoreSnapshot(roomId, json) === 'restored') restored++;
    if (restored > 0)
      this.logger.log(`Restored ${restored} room(s) from snapshot (${prefix})`);
  }

  /** 스냅샷 하나를 메모리로 되살린다. 이미 있는 방·지우는 중인 방은 건드리지 않는다 */
  private restoreSnapshot(
    roomId: Id,
    json: string,
  ): 'restored' | 'finished' | 'skipped' {
    if (
      this.rooms.has(roomId) ||
      this.pendingRemovals.has(roomId) ||
      this.deletedDuringRestore.has(roomId)
    )
      return 'skipped';
    const room = deserializeRoom(json);
    if (!room || room.roomId !== roomId) {
      // 옛 판(카카오 장소 이름·좌표를 담던 v1, #176)은 되살리지 않고 지운다.
      // 더 새 판 스냅샷은 되돌린 배포라서 지우지 않는다(다시 앞으로 배포하면 방이 살아난다)
      if (!room && !isNewerSnapshot(json)) void this.removeSnapshot(roomId);
      return 'skipped';
    }
    // finish 는 Spring 저장이 끝난 방이다. 지우다 실패해 남은 것이므로 되살리지 않는다(리뷰 S3)
    if (room.stage === 'finish') {
      this.markFinished(roomId, room.participants.keys());
      void this.removeSnapshot(roomId);
      return 'finished';
    }
    // 준비 카운트다운 타이머는 프로세스와 함께 사라졌다.
    // 클라이언트도 재연결 시 stage-changed 를 받아 준비를 해제하므로 서버도 맞춘다.
    for (const p of room.participants.values()) p.ready = false;
    this.rooms.set(roomId, room);
    // 마감 타이머도 프로세스와 함께 사라졌다. 남은 시간으로 다시 건다(너무 짧으면 조금 늘린다)
    if (room.deadlineAt !== undefined) {
      const left = Math.max(
        room.deadlineAt - Date.now(),
        this.stageRestoreGraceMs,
      );
      room.deadlineAt = Date.now() + left;
      this.scheduleStageTimer(room, left);
    }
    // 키를 못 읽어 미뤄 둔 나가기를 이제 적용한다(FU-6)
    const leaves = this.pendingLeaves.get(roomId);
    this.pendingLeaves.delete(roomId);
    for (const l of leaves ?? [])
      this.leaveRoom(roomId, l.userId, l.dissolve, l.reason);
    return this.rooms.has(roomId) ? 'restored' : 'skipped';
  }

  private scheduleRestoreRetry(): void {
    if (this.restoreTimer || this.destroying) return;
    this.restoreDelay = this.restoreDelay
      ? Math.min(this.restoreDelay * 2, this.restoreRetryMaxMs)
      : this.restoreRetryMs;
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = undefined;
      void this.retryRestore();
    }, this.restoreDelay);
    this.restoreTimer.unref?.();
  }

  private async retryRestore(): Promise<void> {
    const prefix = this.namespacePrefix;
    if (!this.restoreUncertain || !prefix || !this.snapshots?.enabled) return;
    const saved = await this.snapshots.tryLoadAll(prefix);
    if (!saved) return this.scheduleRestoreRetry();
    this.restoreEntries(saved, prefix);
    this.restoreUncertain = false;
    this.restoreDelay = 0;
    this.deletedDuringRestore.clear();
    // 스냅샷이 없던 방의 미룬 나가기는 할 일이 없다
    this.pendingLeaves.clear();
  }

  /**
   * 전체 복원이 아직이면 이 방의 키를 먼저 읽어 되살린다. 시드·나가기·연결 전에 부른다.
   * 키를 읽지 못하면 'unavailable': 호출한 쪽은 새 방을 만들지 말고 나중에 다시 하게 한다(FU-4).
   */
  async ensureRestored(roomId: Id): Promise<'ok' | 'unavailable'> {
    if (!this.restoreUncertain || this.rooms.has(roomId)) return 'ok';
    if (!this.snapshots?.enabled) return 'ok';
    if (this.deletedDuringRestore.has(roomId)) return 'ok';
    const json = await this.snapshots.get(roomId);
    if (json === undefined) return 'unavailable';
    if (typeof json === 'string') {
      const r = this.restoreSnapshot(roomId, json);
      if (r === 'restored')
        this.logger.log(`Restored room ${roomId} on demand (restore pending)`);
    }
    return 'ok';
  }

  /**
   * 나가기 알림. 복원 불확실 중 키를 읽지 못하면 미뤄 두고 'deferred'(FU-6).
   * 해산이면 키 삭제와 함께 복원이 되살리지 않게 표시한다.
   */
  async leaveRoomRestoring(
    roomId: Id,
    userId: string,
    dissolve: boolean,
    reason: DissolveReason = 'participant-left',
  ): Promise<'left' | 'dissolved' | 'noop' | 'deferred'> {
    if ((await this.ensureRestored(roomId)) === 'unavailable') {
      if (dissolve) {
        this.deletedDuringRestore.add(roomId);
        void this.removeSnapshot(roomId);
        return 'dissolved';
      }
      const list = this.pendingLeaves.get(roomId) ?? [];
      list.push({ userId, dissolve, reason });
      this.pendingLeaves.set(roomId, list);
      return 'deferred';
    }
    return this.leaveRoom(roomId, userId, dissolve, reason);
  }

  /** 시험·점검용 */
  isRestoreUncertain(): boolean {
    return this.restoreUncertain;
  }

  // ===== 끝난 방 =====
  /** 끝난 방과 그때의 참여자를 기억한다. members 를 안 주면 지금 방의 참여자 */
  markFinished(roomId: Id, members?: Iterable<string>): void {
    const now = Date.now();
    for (const [id, f] of this.finishedRooms)
      if (now - f.at > this.finishedTtlMs) this.finishedRooms.delete(id);
    this.finishedRooms.set(roomId, {
      at: now,
      members: new Set(
        members ?? this.rooms.get(roomId)?.participants.keys() ?? [],
      ),
    });
  }

  /**
   * 최근에 끝난 방이고 그 사람이 끝날 때의 참여자인지(메모리에 방이 없을 때만 의미가 있다).
   * 참여자가 아니면 아무 방의 종료 여부를 알 수 없게 false(후속 리뷰 FU-12).
   */
  isFinished(roomId: Id, userId: string): boolean {
    const f = this.finishedRooms.get(roomId);
    if (!f) return false;
    if (Date.now() - f.at > this.finishedTtlMs) {
      this.finishedRooms.delete(roomId);
      return false;
    }
    return !this.rooms.has(roomId) && f.members.has(userId);
  }

  async onModuleDestroy(): Promise<void> {
    // 다른 방의 변경은 먼저 저장해 두고(기다리다 강제 종료돼도 남게), 저장 중인 방을 기다린 뒤 한 번 더 저장한다
    if (this.transitioning.size > 0) {
      await this.flush();
      await this.waitTransitions(this.shutdownWaitMs);
    }
    this.destroying = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const room of this.rooms.values())
      if (room.timeout) clearTimeout(room.timeout);
    for (const t of this.stageTimers.values()) clearTimeout(t);
    this.stageTimers.clear();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    this.restoreTimer = undefined;
    await this.flush();
    await Promise.all(
      Array.from(this.pendingRemovals).map((id) =>
        this.removeSnapshot(id, false),
      ),
    );
  }

  /** 결과 저장 중(transitioning)인 방이 없어질 때까지 기다린다. 최대 ms. 남았으면 false. */
  private async waitTransitions(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    if (this.transitioning.size > 0)
      this.logger.log(
        `Waiting for ${this.transitioning.size} room result save(s) before shutdown`,
      );
    while (this.transitioning.size > 0 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    if (this.transitioning.size > 0) {
      this.logger.warn(
        `Shutdown with ${this.transitioning.size} room result save(s) still running`,
      );
      return false;
    }
    return true;
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.destroying) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      for (const id of Array.from(this.pendingRemovals))
        if (!this.rooms.has(id)) void this.removeSnapshot(id);
        else this.pendingRemovals.delete(id);
      void this.flush();
    }, this.snapshotRetryMs);
    this.retryTimer.unref?.();
  }

  /** 스냅샷을 지운다. 실패하면 다시 시도 목록에 넣는다 */
  private async removeSnapshot(roomId: Id, retry = true): Promise<void> {
    if (!this.snapshots?.enabled) return;
    const ok = await this.snapshots.remove(roomId);
    if (ok || this.rooms.has(roomId)) {
      this.pendingRemovals.delete(roomId);
      return;
    }
    this.pendingRemovals.add(roomId);
    if (retry) this.scheduleRetry();
  }

  private markDirty(roomId: Id): void {
    if (!this.snapshots?.enabled || !this.rooms.has(roomId)) return;
    this.dirty.add(roomId);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => void this.flush());
  }

  private async flush(): Promise<void> {
    this.flushScheduled = false;
    if (!this.snapshots?.enabled) return;
    const ids = Array.from(this.dirty);
    this.dirty.clear();
    await Promise.all(
      ids.map(async (id) => {
        const room = this.rooms.get(id);
        if (!room) return;
        const ok = await this.snapshots!.save(id, serializeRoom(room));
        if (!ok) {
          // 저장 실패: 다음 변경이 없어도 다시 쓴다(리뷰 S8)
          if (this.rooms.has(id)) this.dirty.add(id);
          this.scheduleRetry();
        } else if (!this.rooms.has(id)) {
          // 저장하는 동안 방이 지워졌다: 방금 쓴 키를 다시 지운다
          await this.removeSnapshot(id);
        }
      }),
    );
  }

  /** 단계 전이 시작. 이미 진행 중이면 false */
  beginTransition(roomId: Id): boolean {
    if (this.transitioning.has(roomId)) return false;
    this.transitioning.add(roomId);
    return true;
  }

  endTransition(roomId: Id): void {
    this.transitioning.delete(roomId);
  }

  isTransitioning(roomId: Id): boolean {
    return this.transitioning.has(roomId);
  }

  /** 전원 준비 뒤 카운트다운(READY_COUNTDOWN_MS) 중 */
  isCountingDown(roomId: Id): boolean {
    return this.rooms.get(roomId)?.timeout !== undefined;
  }

  /**
   * 확정값을 계산한 뒤(카운트다운)부터 다음 단계로 넘어갈 때까지(Spring 저장 대기 포함)는
   * 표·선택을 바꾸지 못하게 한다. 판정·확정·저장이 같은 표를 보게 하기 위해서다.
   */
  isLocked(roomId: Id): boolean {
    return this.isTransitioning(roomId) || this.isCountingDown(roomId);
  }

  /**
   * 방 생성 또는 기존 방 반환
   */
  ensureRoom(roomId: string): RoomStore {
    let room = this.rooms.get(roomId);
    if (room) return room;

    room = {
      roomId,
      version: 1,
      updatedAt: Date.now(),
      stage: 'waiting',
      participants: new Map<Id, ExtendedParticipant>(),
      recentMenu: new Map(),
      chat: [],
      final: {
        date: '',
        time: '',
        location: undefined,
        excludeMenu: undefined,
        menu: undefined,
        restaurant: undefined,
      },
      timeout: undefined,
    };

    this.rooms.set(roomId, room);
    // 같은 id 의 옛 방 삭제가 밀려 있으면 취소한다(새 방 저장이 키를 덮는다)
    this.pendingRemovals.delete(roomId);
    this.finishedRooms.delete(roomId);
    this.logger.log(
      `Created new room: ${roomId}, stage: ${room.stage} ${JSON.stringify(
        Array.from(room.recentMenu.entries()),
      )}`,
    );

    return room;
  }

  /**
   * 방 상태 가져오기 (읽기 전용)
   */
  getRoom(roomId: string): RoomStore | undefined {
    return this.rooms.get(roomId);
  }
  /**
   * 방 삭제
   */
  deleteRoom(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    if (room?.timeout) clearTimeout(room.timeout);
    this.clearStageTimer(roomId);
    const deleted = this.rooms.delete(roomId);
    this.lastSeen.delete(roomId);
    if (this.restoreUncertain) this.deletedDuringRestore.add(roomId);
    this.dirty.delete(roomId);
    this.transitioning.delete(roomId);
    void this.removeSnapshot(roomId);
    if (deleted) {
      this.logger.log(`Deleted room: ${roomId}`);
    }
    return deleted;
  }

  /**
   * 버전 증가 및 업데이트 시간 갱신
   */
  bump(room: RoomStore): void {
    room.version += 1;
    room.updatedAt = Date.now();
    this.markDirty(room.roomId);
  }

  /**
   * 참여자 검증
   */
  canJoin(roomId: string, userId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    return room.participants.has(userId);
  }

  /**
   * 참여자 추가
   */
  addParticipant(roomId: string, userId: string, username?: string): void {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = this.ensureRoom(roomId);
      this.rooms.set(roomId, room);
    }

    const participant: ExtendedParticipant = {
      userId,
      username: username ?? '',
      userProfileImageURL: '',
      ready: false,
    };
    const existingParticipant = room.participants.get(userId);
    if (existingParticipant) {
      return;
    } else {
      room.participants.set(userId, participant);
    }
    this.bump(room);
    this.logger.log(`User ${userId} added to room ${roomId}`);
  }

  /**
   * 참여자 제거
   */
  removeParticipant(roomId: string, userId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;

    const deleted = room.participants.delete(userId);
    if (deleted) {
      this.bump(room);
      this.logger.log(`User ${userId} removed from room ${roomId}`);
    }
    return deleted;
  }

  /**
   * 참여자 목록 가져오기
   */
  getParticipants(roomId: string): Map<Id, ExtendedParticipant> {
    const room = this.rooms.get(roomId);
    return room?.participants ?? new Map<Id, ExtendedParticipant>();
  }

  /**
   * 방의 참여자 수 반환
   */
  getParticipantCount(roomId: string): number {
    const room = this.rooms.get(roomId);
    return room?.participants.size || 0;
  }
  getFinalState(roomId: string): FinalState | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;
    return room?.final;
  }
  /**
   * 방 단계 변경
   */
  setStage(
    roomId: string,
    stage: AnnouncementStage | InvitationStage,
  ): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;

    room.stage = stage;
    this.bump(room);
    this.logger.log(`Room ${roomId} stage changed to ${stage}`);
    return true;
  }

  // ===== 재조율 =====
  /**
   * 확정 전에 앞 단계 하나로 돌아간다. 그 단계와 그 단계에 기대는 뒤 단계의 선택·확정값만 지운다.
   * - 날짜: 날짜 선택, 시간 선택·확정 (시간은 날짜에 기댄다)
   * - 장소 투표: 장소 표·확정, 식당 후보·선택 (식당은 장소 근처에서 찾는다)
   * - 메뉴 제외: 제외·확정, 메뉴판·표, 식당
   * - 메뉴: 메뉴 표·확정, 식당
   * 장소 후보처럼 다시 쓸 수 있는 것은 남긴다. 모두의 준비는 풀린다(이전 동의 무효).
   * order 는 그 방 종류의 단계 순서(AnnouncementStageMap 등)다.
   */
  recoordinate(
    roomId: Id,
    target: string,
    order: Record<string, number>,
    userId?: Id,
  ):
    | 'ok'
    | 'no-room'
    | 'invalid'
    | 'not-before'
    | 'locked'
    | 'limit'
    | 'user-limit' {
    const room = this.rooms.get(roomId);
    if (!room) return 'no-room';
    if (!RECOORDINATE_TARGETS.includes(target) || !(target in order))
      return 'invalid';
    const current = order[room.stage];
    if (
      room.stage === 'finish' ||
      room.stage === 'waiting' ||
      current === undefined ||
      current <= order[target]
    )
      return 'not-before';
    if (this.isLocked(roomId)) return 'locked';
    if ((room.recoordinations ?? 0) >= this.recoordinateMax) return 'limit';
    const byUser = room.recoordinatedBy ?? {};
    if (
      userId !== undefined &&
      (byUser[String(userId)] ?? 0) >= this.recoordinatePerUser
    )
      return 'user-limit';

    const f = room.final;
    const clearRestaurant = () => {
      room.restaurant = undefined;
      f.restaurant = undefined;
    };
    const clearMenu = () => {
      room.menu = undefined;
      f.menu = undefined;
      // 못 먹는 메뉴부터 다시 고르면 메뉴판도 처음부터 만든다
      room.menuShown = undefined;
    };
    switch (target) {
      case 'date':
        room.date?.pickedByUser.clear();
        room.time = undefined;
        f.date = '';
        f.time = '';
        break;
      case 'location-vote':
        room.location?.votes.forEach((set) => set.clear());
        f.location = undefined;
        clearRestaurant();
        break;
      case 'exclude-menu':
        room.excludeMenu?.userExclusions.clear();
        f.excludeMenu = undefined;
        clearMenu();
        clearRestaurant();
        break;
      case 'menu':
        room.menu?.menuPerUserSelections.forEach((set) => set.clear());
        f.menu = undefined;
        clearRestaurant();
        break;
    }
    // 직접 앞 단계로 돌아가면 그 단계부터는 다시 고르기를 새로 한 번 준다(#187)
    if (room.stageRetries)
      for (const stage of Object.keys(room.stageRetries))
        if ((order[stage] ?? 0) >= order[target])
          delete room.stageRetries[stage];
    room.stage = target as AnnouncementStage | InvitationStage;
    room.recoordinations = (room.recoordinations ?? 0) + 1;
    if (userId !== undefined)
      room.recoordinatedBy = {
        ...byUser,
        [String(userId)]: (byUser[String(userId)] ?? 0) + 1,
      };
    for (const p of room.participants.values()) p.ready = false;
    this.bump(room);
    this.logger.log(`Room ${roomId} recoordinated back to ${target}`);
    return 'ok';
  }

  /** 남은 다시 추천받기 횟수 */
  menuRerollsLeft(roomId: Id): number {
    const room = this.rooms.get(roomId);
    return Math.max(0, this.menuRerollMax - (room?.menuRerolls ?? 0));
  }

  /**
   * AI 메뉴 다시 추천받기(#155). 지금 메뉴판을 기억해 두고 메뉴 상태를 비운다.
   * 새 메뉴판은 메뉴 화면이 초기 상태를 다시 요청할 때 만든다(앞에 보인 메뉴는 뺀다).
   * 모두의 메뉴 선택과 준비가 풀린다.
   */
  rerollMenu(roomId: Id): 'ok' | 'no-room' | 'not-menu' | 'locked' | 'limit' {
    const room = this.rooms.get(roomId);
    if (!room) return 'no-room';
    if (room.stage !== 'menu' || !room.menu) return 'not-menu';
    if (this.isLocked(roomId)) return 'locked';
    if ((room.menuRerolls ?? 0) >= this.menuRerollMax) return 'limit';
    const seen = new Map(
      (room.menuShown ?? []).map((m) => [m.code, m] as const),
    );
    for (const m of room.menu.availableMenus)
      seen.set(m.code, { code: m.code, label: m.label });
    room.menuShown = Array.from(seen.values());
    room.menu = undefined;
    room.final.menu = undefined;
    room.menuRerolls = (room.menuRerolls ?? 0) + 1;
    // 새 메뉴판이면 다시 고르기를 새로 한 번 준다(#187)
    if (room.stageRetries) delete room.stageRetries.menu;
    for (const p of room.participants.values()) p.ready = false;
    this.bump(room);
    this.logger.log(`Room ${roomId} rerolled menu (${room.menuRerolls})`);
    return 'ok';
  }

  // ===== 단계 마감 타이머 =====
  /** 마감 타이머를 거는 단계인지 */
  isTimedStage(stage: string): boolean {
    return this.stageTimerMs !== 0 && stage !== 'waiting' && stage !== 'finish';
  }

  /**
   * 단계의 기본 마감 시간(ms).
   * ROOM_STAGE_TIMER_SECONDS_<STAGE>(예: _LOCATION_VOTE) → ROOM_STAGE_TIMER_SECONDS(모든 단계) → 단계 표 순서로 찾는다.
   * 단계별 값은 길이만 바꾼다(0 이나 빈 값은 무시). 타이머를 끄는 것은 ROOM_STAGE_TIMER_SECONDS=0 뿐이다.
   */
  stageDurationMs(stage: string): number {
    const key = `ROOM_STAGE_TIMER_SECONDS_${stage.toUpperCase().replace(/-/g, '_')}`;
    const own = envSecondsOrUndefined(key);
    if (own !== undefined && own > 0) return own;
    if (this.stageTimerMs !== undefined) return this.stageTimerMs;
    return (
      (STAGE_TIMER_DEFAULT_SECONDS[stage] ?? STAGE_TIMER_FALLBACK_SECONDS) *
      1000
    );
  }

  /**
   * 새 단계(또는 같은 단계의 새 라운드)를 시작한다. 단계 번호를 올리고 마감 타이머를 새로 건다.
   * stage-changed 를 보내기 직전에 부른다.
   */
  startStageClock(roomId: Id): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    room.stageSeq = (room.stageSeq ?? 0) + 1;
    room.extended = false;
    room.extendCount = 0;
    room.extendedByUser = {};
    room.lastExtendAt = undefined;
    room.lastExtendBy = undefined;
    room.shortened = false;
    room.timerSettled = false;
    room.lastStageGraceUsed = false;
    this.clearStageTimer(roomId);
    room.deadlineAt = undefined;
    if (this.isTimedStage(room.stage)) {
      const ms = this.stageDurationMs(room.stage);
      room.deadlineAt = Date.now() + ms;
      this.scheduleStageTimer(room, ms);
    }
    this.markDirty(roomId);
  }

  /** 마감 타이머를 멈춘다(아무도 없을 때, 마지막 확인 단계에서 마감됐을 때) */
  pauseStageTimer(roomId: Id): void {
    const room = this.rooms.get(roomId);
    this.clearStageTimer(roomId);
    if (!room || room.deadlineAt === undefined) return;
    room.deadlineAt = undefined;
    this.markDirty(roomId);
  }

  /** 마지막 확인 단계에서 마감됐다. 타이머를 멈추고, 다시 들어와도 새로 걸지 않는다 */
  settleStageTimer(roomId: Id): void {
    const room = this.rooms.get(roomId);
    this.pauseStageTimer(roomId);
    if (!room) return;
    room.timerSettled = true;
    this.markDirty(roomId);
  }

  /**
   * 마감이 됐는데 모두 준비해 넘어가는 중(잠금)이라 처리하지 못했다. 잠시 뒤 다시 본다.
   * 준비가 풀려 카운트다운이 취소되면 그때 마감을 처리하고, 단계가 넘어갔으면 아무것도 하지 않는다.
   */
  recheckDeadlineSoon(roomId: Id, ms = 1000): void {
    const room = this.rooms.get(roomId);
    if (!room || room.deadlineAt === undefined) return;
    this.scheduleStageTimer(room, ms);
  }

  /** 멈춘 타이머를 다시 건다(누가 다시 들어왔을 때). 새로 걸었으면 true */
  resumeStageTimer(roomId: Id): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.deadlineAt !== undefined || room.timerSettled)
      return false;
    if (!this.isTimedStage(room.stage) || this.isLocked(roomId)) return false;
    const ms = this.stageDurationMs(room.stage);
    room.deadlineAt = Date.now() + ms;
    this.scheduleStageTimer(room, ms);
    this.markDirty(roomId);
    return true;
  }

  /** 지금 단계에서 연장한 횟수. 옛 스냅샷(extended 만 있음)은 다 쓴 것으로 본다 */
  private extendCountOf(room: RoomStore): number {
    if (typeof room.extendCount === 'number') return room.extendCount;
    return room.extended ? this.stageExtendMax : 0;
  }

  /**
   * 지금 단계 마감을 한 번 늘린다. 못 늘리면 그 이유 문자열을 돌려준다.
   * - no-timer: 타이머가 없는 단계이거나 멈춤
   * - limit: 이 단계에서 방 전체 연장 횟수를 다 씀
   * - user-limit: 이 사람이 이 단계에서 쓸 수 있는 횟수를 다 씀
   * - just-extended: 방금 다른 사람이 늘림(동시에 누름)
   * - locked: 모두 준비해 넘어가는 중
   * - expired: 이미 마감 시각이 지남
   */
  extendStage(
    roomId: Id,
    userId?: string,
  ):
    | 'ok'
    | 'no-timer'
    | 'limit'
    | 'user-limit'
    | 'just-extended'
    | 'just-extended-self'
    | 'locked'
    | 'expired' {
    const room = this.rooms.get(roomId);
    if (!room || room.deadlineAt === undefined) return 'no-timer';
    const now = Date.now();
    if (now >= room.deadlineAt) return 'expired';
    if (this.isLocked(roomId)) return 'locked';
    const count = this.extendCountOf(room);
    if (count >= this.stageExtendMax) return 'limit';
    if (
      room.lastExtendAt !== undefined &&
      now - room.lastExtendAt < this.stageExtendGapMs
    )
      return userId !== undefined && room.lastExtendBy === userId
        ? 'just-extended-self'
        : 'just-extended';
    const byUser = room.extendedByUser ?? {};
    if (
      userId !== undefined &&
      (byUser[userId] ?? 0) >= this.stageExtendPerUser
    )
      return 'user-limit';
    room.deadlineAt += this.stageExtendMs;
    room.extendCount = count + 1;
    room.extended = room.extendCount >= this.stageExtendMax;
    if (userId !== undefined)
      room.extendedByUser = { ...byUser, [userId]: (byUser[userId] ?? 0) + 1 };
    room.lastExtendAt = now;
    room.lastExtendBy = userId;
    this.scheduleStageTimer(room, room.deadlineAt - now);
    this.markDirty(roomId);
    return 'ok';
  }

  /**
   * 3명 이상 방에서 한 명 빼고 모두 준비했으면 남은 시간을 짧게 줄인다. 단계마다 한 번만 한다.
   * 마지막 식당 단계는 마감돼도 자동 확정하지 않으므로 줄이지 않는다. 줄였으면 true.
   */
  shortenForLastOne(roomId: Id): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.deadlineAt === undefined || room.shortened) return false;
    if (this.stageLastOneMs <= 0 || room.stage === 'restaurant') return false;
    const total = room.participants.size;
    if (total < this.stageLastOneMinPeople) return false;
    if (this.getParticipantReadyCount(roomId) !== total - 1) return false;
    if (this.isLocked(roomId)) return false;
    // 남은 사람이 이 단계에서 직접 시간을 늘렸으면 줄이지 않는다(늘린 시간을 없애지 않는다)
    const last = [...room.participants.values()].find((p) => !p.ready);
    if (last && (room.extendedByUser?.[last.userId] ?? 0) > 0) return false;
    const now = Date.now();
    if (room.deadlineAt - now <= this.stageLastOneMs) return false;
    room.deadlineAt = now + this.stageLastOneMs;
    room.shortened = true;
    // 앞당긴 마감에 맞춰 다시 건다(지금 걸린 타이머는 더 늦게 울린다)
    this.scheduleStageTimer(room, this.stageLastOneMs);
    this.markDirty(roomId);
    return true;
  }

  /**
   * 마지막 단계 마감 뒤 유예를 한 번 건다(C-02). 이미 썼거나 끈 설정이면 false.
   * 준비하지 않은 사람 하나가 모두를 막지 않도록, 유예 뒤에는 준비한 사람 기준으로 정한다.
   */
  grantLastStageGrace(roomId: Id): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.lastStageGraceUsed || this.lastStageGraceMs <= 0)
      return false;
    room.lastStageGraceUsed = true;
    room.deadlineAt = Date.now() + this.lastStageGraceMs;
    this.scheduleStageTimer(room, this.lastStageGraceMs);
    this.markDirty(roomId);
    return true;
  }

  /** 준비한 참여자 id */
  getReadyUserIds(roomId: Id): string[] {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    return [...room.participants.values()]
      .filter((p) => p.ready)
      .map((p) => String(p.userId));
  }

  /** 마감 시각이 지났는지(타이머 콜백이 돌기 전이라도 서버 시각으로 본다) */
  isPastDeadline(roomId: Id, now = Date.now()): boolean {
    const at = this.rooms.get(roomId)?.deadlineAt;
    return at !== undefined && now >= at;
  }

  getStageSeq(roomId: Id): number {
    return this.rooms.get(roomId)?.stageSeq ?? 0;
  }

  /** 화면에 보낼 타이머 상태. 남은 시간은 화면이 serverNow 와 제 시계의 차이로 맞춰 계산한다 */
  getStageTimer(roomId: Id): {
    stage: string;
    stageSeq: number;
    deadlineAt: number | null;
    serverNow: number;
    extended: boolean;
    extendMs: number;
    extendsLeft: number;
    extendMax: number;
    extendPerUser: number;
    extendedByUser: Record<string, number>;
    durationMs: number | null;
  } {
    const room = this.rooms.get(roomId);
    const count = room ? this.extendCountOf(room) : 0;
    const left = Math.max(0, this.stageExtendMax - count);
    const stage = room?.stage ?? 'waiting';
    return {
      stage,
      stageSeq: room?.stageSeq ?? 0,
      deadlineAt: room?.deadlineAt ?? null,
      serverNow: Date.now(),
      // 옛 화면은 extended 가 true 면 연장 버튼을 숨긴다. 남은 횟수가 없을 때만 true
      extended: left === 0,
      extendMs: this.stageExtendMs,
      extendsLeft: left,
      extendMax: this.stageExtendMax,
      // 화면이 내 남은 횟수(한 사람 한도 - 내가 쓴 횟수)를 계산한다
      extendPerUser: this.stageExtendPerUser,
      extendedByUser: { ...(room?.extendedByUser ?? {}) },
      durationMs: this.isTimedStage(stage) ? this.stageDurationMs(stage) : null,
    };
  }

  private clearStageTimer(roomId: Id): void {
    const t = this.stageTimers.get(roomId);
    if (t) clearTimeout(t);
    this.stageTimers.delete(roomId);
  }

  private scheduleStageTimer(room: RoomStore, ms: number): void {
    this.clearStageTimer(room.roomId);
    if (this.destroying) return;
    const { roomId } = room;
    const seq = room.stageSeq ?? 0;
    const t = setTimeout(() => {
      this.stageTimers.delete(roomId);
      const now = this.rooms.get(roomId);
      // 그 사이 방이 바뀌었거나(해산·재생성) 단계가 넘어갔으면 아무것도 하지 않는다
      if (now !== room || (room.stageSeq ?? 0) !== seq) return;
      if (room.deadlineAt === undefined) return;
      const left = room.deadlineAt - Date.now();
      if (left > 0) return this.scheduleStageTimer(room, left);
      this.eventEmitter.emit('stage-deadline', {
        roomId,
        stage: room.stage,
        stageSeq: seq,
      });
    }, ms);
    t.unref?.();
    this.stageTimers.set(roomId, t);
  }

  /**
   * 방 단계 가져오기
   */
  getStage(roomId: string): AnnouncementStage | InvitationStage {
    const room = this.rooms.get(roomId);
    if (!room) return 'waiting';
    return room.stage;
  }

  /** 현재 단계 상태를 다시 보내게 한다. target(소켓 id)이 있으면 그 소켓에만 간다 */
  getStageState(roomId: string, target?: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this.eventEmitter.emit('request-initial-state', {
      roomId,
      stage: room.stage,
      target,
    });
  }
  /**
   * 채팅 메시지 추가
   */
  addChatMessage(roomId: string, message: ChatMessage): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    // 방 안 번호를 1씩 매긴다. 예전 스냅샷(번호 없음)은 남은 메시지의 가장 큰 번호에서 이어 간다
    const last =
      room.chatSeq ?? Math.max(0, ...room.chat.map((m) => m.seq ?? 0));
    room.chatSeq = last + 1;
    message.seq = room.chatSeq;
    room.chat.push(message);
    // 최근 100개만 유지
    if (room.chat.length > 100) {
      room.chat = room.chat.slice(-100);
    }
    this.bump(room);
  }

  /**
   * 채팅 메시지 가져오기
   */
  getChatMessages(roomId: string): ChatMessage[] {
    const room = this.rooms.get(roomId);
    return room?.chat || [];
  }

  /** 같은 사람이 같은 화면 id 로 이미 보낸 메시지(최근 100개 안에서) */
  findChatByClientId(
    roomId: string,
    userId: string,
    clientMessageId: string,
  ): ChatMessage | undefined {
    return this.rooms
      .get(roomId)
      ?.chat.find(
        (m) =>
          m.clientMessageId === clientMessageId &&
          String(m.user?.userId) === String(userId),
      );
  }

  /** afterSeq 다음 메시지들(남아 있는 최근 100개 안에서) */
  getChatAfter(roomId: string, afterSeq: number): ChatMessage[] {
    return (this.rooms.get(roomId)?.chat ?? []).filter(
      (m) => (m.seq ?? 0) > afterSeq,
    );
  }

  getChatSeq(roomId: string): number {
    return this.rooms.get(roomId)?.chatSeq ?? 0;
  }

  /**
   * 참여자 준비 상태 업데이트
   */
  updateParticipantReadyState(
    roomId: string,
    userId: string,
    isReady: boolean,
  ): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    // 단계 전이(Spring 저장 대기) 중에는 준비를 바꿀 수 없다. 카운트다운 중 준비 해제는 허용한다(취소).
    if (this.transitioning.has(roomId)) return false;
    const participant = room.participants.get(userId);
    if (!participant) return false;
    // 이미 같은 상태면 아무것도 바꾸지 않는다. 준비한 사람이 다시 보내도 카운트다운이 처음부터 다시 돌지 않는다(재리뷰 R2-12)
    if (participant.ready === isReady) return true;
    if (room.timeout) {
      clearTimeout(room.timeout);
      room.timeout = undefined;
      // 카운트다운이 취소되면 모두 준비했을 때 계산한 확정값을 남기지 않는다.
      // 다음에 모두 준비하면 다시 계산한다(재리뷰 V1-1)
      clearUndecidedFinal(room, room.stage);
    }
    participant.ready = isReady;
    this.bump(room);
    const readyCount = this.getParticipantReadyCount(roomId);
    if (readyCount === room.participants.size) {
      this.logger.log(`All participants are ready in room ${roomId}`);
      this.eventEmitter.emit('request-final-state', {
        roomId,
        stage: room.stage,
      });
      room.timeout = setTimeout(() => {
        room.timeout = undefined;
        const afterReadyCount = this.getParticipantReadyCount(roomId);
        if (afterReadyCount === room.participants.size) {
          this.eventEmitter.emit('ready-state-completed', {
            roomId,
            stage: room.stage,
          });
        }
      }, READY_COUNTDOWN_MS);
    }
    return true;
  }

  /**
   * 참여자 전체 준비 상태 가져오기
   */
  getParticipantReadyCount(roomId: string): number {
    const room = this.rooms.get(roomId);
    if (!room) return 0;

    return Array.from(room.participants.values()).filter(
      (participant) => participant.ready === true,
    ).length;
  }

  /**
   * 모든 참여자의 준비 상태 초기화
   */
  resetParticipantsReadyState(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    for (const participant of room.participants.values()) {
      participant.ready = false;
    }
    this.bump(room);
    this.logger.log(`Reset all participants' ready state in room ${roomId}`);
  }

  /**
   * 다음 단계로 넘어가기 전에 동점 여부 확인
   * TODO: 도메인별 tie-break 규칙을 구현하여 실제 동점 여부를 판별
   */
  hasPendingTie(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const stage = room.stage;
    // TODO: stage별 도메인 상태를 확인하여 동점 상황을 판별
    // 예: stage 2 (장소 투표)에서 최다 득표가 복수인 경우 등
    void stage; // placeholder to avoid unused var lint
    return false;
  }

  /**
   * 모든 방 목록 반환
   */
  getAllRooms(): Map<Id, RoomStore> {
    return this.rooms;
  }

  /** 소켓이 방에 붙었다 */
  noteConnected(roomId: Id): void {
    this.connections.set(roomId, (this.connections.get(roomId) ?? 0) + 1);
    this.lastSeen.set(roomId, Date.now());
  }

  /** 소켓이 방에서 끊겼다 */
  noteDisconnected(roomId: Id): void {
    const n = (this.connections.get(roomId) ?? 0) - 1;
    if (n > 0) this.connections.set(roomId, n);
    else this.connections.delete(roomId);
    // 이미 지워진 방이면 기록을 남기지 않는다. 정리는 남아 있는 방만 돈다
    if (this.rooms.has(roomId)) this.lastSeen.set(roomId, Date.now());
    else this.lastSeen.delete(roomId);
  }

  getConnectionCount(roomId: Id): number {
    return this.connections.get(roomId) ?? 0;
  }

  private startSweep(): void {
    if (this.sweepTimer || this.destroying) return;
    this.sweepTimer = setInterval(
      () => this.cleanupInactiveRooms(),
      this.sweepIntervalMs,
    );
    this.sweepTimer.unref();
  }

  /**
   * 아무도 연결돼 있지 않고 오래 조용한 방을 지운다(메모리 관리용).
   * - finish(저장 끝남): 마지막 사람이 탭을 닫고 finishedIdleMs 가 지나면 끝난 방으로 기록하고 지운다.
   *   늦게 다시 들어온 참여자는 Forbidden 대신 room-finished 를 받는다.
   * - 그 밖의 단계: activeIdleMs(기본 3일, 스냅샷 보관 기간과 같음) 동안 아무도 없으면 지운다.
   * 복원 중에는 지우지 않는다.
   */
  cleanupInactiveRooms(now = Date.now()): number {
    if (this.restoreUncertain || this.destroying) return 0;
    let cleaned = 0;
    for (const [roomId, room] of Array.from(this.rooms.entries())) {
      if (this.getConnectionCount(roomId) > 0) continue;
      if (this.transitioning.has(roomId) || room.timeout) continue;
      const last = Math.max(room.updatedAt, this.lastSeen.get(roomId) ?? 0);
      const finished = room.stage === 'finish';
      const ttl = finished ? this.finishedIdleMs : this.activeIdleMs;
      if (now - last < ttl) continue;
      if (finished) this.markFinished(roomId);
      this.deleteRoom(roomId);
      cleaned++;
      this.logger.log(
        `Cleaned up inactive room ${roomId} (stage ${room.stage}, idle ${Math.round((now - last) / 1000)}s)`,
      );
    }
    return cleaned;
  }

  /**
   * 방 초기화 (리셋)
   */
  resetRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    room.stage = 'waiting';
    room.version = 1;
    room.updatedAt = Date.now();
    room.participants.clear();
    room.chat = [];
    this.markDirty(roomId);

    this.logger.log(`Room ${roomId} reset`);
  }

  /**
   * 이벤트 에미터 가져오기
   */
  getEventEmitter(): EventEmitter {
    return this.eventEmitter;
  }

  /** 서버 쪽 사정으로 방을 닫는다(결과 저장 409 data 없음 등). 해산 이벤트 후 삭제 */
  closeRoom(roomId: string, reason: string): void {
    if (!this.rooms.has(roomId)) return;
    this.eventEmitter.emit('room-dissolved', { roomId, reason });
    this.deleteRoom(roomId);
  }

  /**
   * Spring 의 참여 취소 알림(contracts/participation-cancel.md §3).
   * dissolve=false: 그 사용자를 명단·투표·선택에서 빼고 모두의 준비를 푼다.
   * dissolve=true: 방을 지운다(스냅샷 포함). 같은 id 로 다시 시드가 오면 새 방이 된다.
   * 방이 없으면 아무것도 하지 않는다(멱등). 알림은 이벤트로 내보내 게이트웨이가 방송한다.
   * reason: 방을 닫는 까닭. 작성자가 공고를 취소하면 'announcement-canceled'(Spring 이 쿼리로 보냄).
   */
  leaveRoom(
    roomId: string,
    userId: string,
    dissolve: boolean,
    reason: DissolveReason = 'participant-left',
  ): 'left' | 'dissolved' | 'noop' {
    const room = this.rooms.get(roomId);
    if (!room) {
      // 메모리에 없어도(복원 실패 등) 스냅샷이 남아 있을 수 있다. 다음 재시작에 되살아나지 않게 지운다(리뷰 S3)
      if (dissolve) {
        if (this.restoreUncertain) this.deletedDuringRestore.add(roomId);
        void this.removeSnapshot(roomId);
      }
      return 'noop';
    }
    if (dissolve) {
      this.eventEmitter.emit('room-dissolved', {
        roomId,
        reason,
        userId,
      });
      this.deleteRoom(roomId);
      return 'dissolved';
    }
    if (!room.participants.has(userId)) {
      // 그 사람을 넣는 시드보다 나가기가 먼저 왔다. 늦게 온 시드가 넣지 않게 남긴다(FU-11)
      (room.departed ??= new Map()).set(userId, Date.now());
      return 'noop';
    }
    room.participants.delete(userId);
    (room.departed ??= new Map()).set(userId, Date.now());
    if (room.timeout) {
      clearTimeout(room.timeout);
      // 카운트다운 중에 나가 표가 바뀌면 그때 계산한 확정값은 맞지 않는다(재리뷰 N2)
      clearUndecidedFinal(room, room.stage);
    }
    room.timeout = undefined;
    room.location?.votes.forEach((set) => set.delete(userId));
    room.menu?.menuPerUserSelections.forEach((set) => set.delete(userId));
    room.restaurant?.restaurantUserList.delete(userId);
    room.excludeMenu?.userExclusions.delete(userId);
    room.date?.pickedByUser.delete(userId);
    room.time?.pickedByUser.delete(userId);
    room.recentMenu.delete(userId);
    for (const p of room.participants.values()) p.ready = false;
    this.bump(room);
    this.logger.log(`User ${userId} left room ${roomId} (by Spring)`);
    this.eventEmitter.emit('room-participant-left', { roomId, userId });
    return 'left';
  }

  /**
   * 권위 시드(Spring 입장 API 가 DB 참여자 목록으로 보낸 시드)에 없는 참가자를 뺀다(리뷰 S2).
   * 나가기 알림이 유실됐거나 재시작 복원으로 나간 사람이 돌아온 경우를 바로잡는다.
   * 정리 방식은 나가기 알림(dissolve:false)과 같다. 이벤트 경로의 시드는 커밋 전 발행일 수 있어 권위가 없다.
   */
  private dropMissingParticipants(
    roomId: string,
    participants: Array<{ userId: string }>,
  ): void {
    const keep = new Set((participants ?? []).map((p) => p?.userId));
    if (keep.size === 0) return;
    const room = this.rooms.get(roomId);
    if (!room) return;
    for (const uid of Array.from(room.participants.keys()))
      if (!keep.has(uid)) {
        this.logger.log(
          `Room ${roomId} authoritative seed dropped participant ${uid}`,
        );
        this.leaveRoom(roomId, uid, false);
      }
  }

  /**
   * 이미 있는 방에 다시 시드가 오면(완료 이벤트 재전달, 입장 API) 진행 상태는 그대로 두고
   * 빠진 참가자만 더한다. Spring 이 커밋 전에 완료 이벤트를 발행해 마지막 참가자가
   * 빠진 명단으로 방이 먼저 만들어지는 경우를 입장 API 가 바로잡는다.
   */
  private mergeParticipants(
    roomId: string,
    participants: Array<{
      userId: string;
      username: string;
      userProfileImageURL?: string;
    }>,
    recentMenu: Array<
      { userId: string; menu: MenuRecommendation[] } & MemberTaste
    >,
  ): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const added: string[] = [];
    const now = Date.now();
    for (const [uid, at] of room.departed ?? [])
      if (now - at > this.departedWindowMs) room.departed!.delete(uid);
    for (const p of participants ?? []) {
      if (!p?.userId || room.participants.has(p.userId)) continue;
      if (room.departed?.has(p.userId)) {
        // 나가기 알림보다 늦게 도착한 시드(입장 API 가 나가기 전에 읽은 명단)다(재리뷰 R2-5)
        this.logger.log(
          `Room ${roomId} seed skipped participant ${p.userId} who just left`,
        );
        continue;
      }
      room.participants.set(p.userId, {
        userId: p.userId,
        username: p.username,
        userProfileImageURL: p.userProfileImageURL ?? '',
        ready: false,
      });
      added.push(p.userId);
    }
    for (const r of recentMenu ?? [])
      if (r?.userId && !room.recentMenu.has(r.userId))
        room.recentMenu.set(r.userId, r.menu);
    const tastesChanged = setTastes(room, recentMenu, false);
    if (added.length === 0) {
      // 명단은 같아도 취향이 새로 왔으면 저장한다(예전 Spring 이 만든 방에 새 Spring 이 다시 시드)
      if (tastesChanged) this.bump(room);
      return;
    }
    this.bump(room);
    this.logger.log(
      `Room ${roomId} re-seeded: added participant(s) ${added.join(',')}`,
    );
  }

  /**
   * 외부 API로부터 전달받은 Announcement 초기 데이터로 룸 시드
   */
  seedFromAnnouncement(
    roomId: string,
    dto: AnnouncementRequestDto,
    authoritative = false,
  ): void {
    if (this.rooms.has(roomId)) {
      if (authoritative || dto.authoritative === true)
        this.dropMissingParticipants(roomId, dto.participants);
      return this.mergeParticipants(
        roomId,
        dto.participants.map((p) => ({ ...p, username: p.userName })),
        dto.recentMenu,
      );
    }
    const room = this.ensureRoom(roomId);
    room.locationInitial = dto.location;
    room.meetingAt = dto.meetingAt;
    // 참가자 세팅 (announcement: userName)
    room.participants = new Map(
      dto.participants.map((p) => [
        p.userId,
        {
          userId: p.userId,
          username: p.userName,
          userProfileImageURL: p.userProfileImageURL ?? '',
          ready: false,
        },
      ]),
    );
    // 최근 메뉴 세팅
    room.recentMenu = new Map(dto.recentMenu.map((r) => [r.userId, r.menu]));
    setTastes(room, dto.recentMenu, true);
    this.bump(room);
  }

  /**
   * 외부 API로부터 전달받은 Invitation 초기 데이터로 룸 시드
   */
  seedFromInvitation(
    roomId: string,
    dto: InvitationRequestDto,
    authoritative = false,
  ): void {
    if (this.rooms.has(roomId)) {
      if (authoritative || dto.authoritative === true)
        this.dropMissingParticipants(roomId, dto.participants);
      return this.mergeParticipants(
        roomId,
        dto.participants.map((p) => ({ ...p, username: nameOf(p) })),
        dto.recentMenu,
      );
    }
    const room = this.ensureRoom(roomId);
    // 참가자 세팅. Spring 은 공고와 같은 모양(userName)으로 보낸다
    room.participants = new Map(
      dto.participants.map((p) => [
        p.userId,
        {
          userId: p.userId,
          username: nameOf(p),
          userProfileImageURL: p.userProfileImageURL ?? '',
          ready: false,
        },
      ]),
    );
    // 최근 메뉴 세팅
    room.recentMenu = new Map(dto.recentMenu.map((r) => [r.userId, r.menu]));
    setTastes(room, dto.recentMenu, true);
    this.bump(room);
  }
}

/**
 * 시드의 참여자별 취향을 방에 담는다. 취향 필드가 하나도 없으면(예전 Spring) 담지 않는다.
 * replace 면 통째로 바꾸고, 아니면 보낸 사람 것만 새 값으로 바꾼다. 바뀐 것이 있으면 true.
 */
function setTastes(
  room: RoomStore,
  items: Array<{ userId: string } & MemberTaste> | undefined,
  replace: boolean,
): boolean {
  const before = JSON.stringify(Array.from(room.tastes?.entries() ?? []));
  if (replace || !room.tastes) room.tastes = new Map();
  const list = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  for (const r of items ?? []) {
    if (!r?.userId) continue;
    const t: MemberTaste = {
      likes: list(r.likes),
      dislikes: list(r.dislikes),
      allergies: list(r.allergies),
      customAllergies: list(r.customAllergies),
      customLikes: list(r.customLikes),
      customDislikes: list(r.customDislikes),
    };
    const any = [
      t.likes,
      t.dislikes,
      t.allergies,
      t.customAllergies,
      t.customLikes,
      t.customDislikes,
    ].some((v) => (v ?? []).length > 0);
    if (any) room.tastes.set(r.userId, t);
    else if ('likes' in r || 'allergies' in r) room.tastes.delete(r.userId); // 새 Spring 이 빈 취향을 보냄
  }
  return JSON.stringify(Array.from(room.tastes.entries())) !== before;
}
