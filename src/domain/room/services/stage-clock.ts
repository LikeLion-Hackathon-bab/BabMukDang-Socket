import { Id } from 'src/domain/common/types';
import { RoomStore } from '../types/room.type';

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
export function envSecondsOrUndefined(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : undefined;
}

/**
 * 마감 타이머 설정. 방 저장소(RoomStoreService)의 공개 필드를 그대로 읽는다.
 * 시험·운영이 저장소 필드를 바꾸면 바로 반영된다.
 */
export interface StageClockSettings {
  stageTimerMs: number | undefined;
  stageExtendMs: number;
  stageExtendMax: number;
  stageExtendPerUser: number;
  stageExtendGapMs: number;
  stageLastOneMs: number;
  stageLastOneMinPeople: number;
  lastStageGraceMs: number;
}

/** 마감 타이머가 방 저장소에 부탁하는 일 */
export interface StageClockHost {
  getRoom(roomId: Id): RoomStore | undefined;
  /** 다음 단계로 넘어가는 중(카운트다운·결과 저장)인지 */
  isLocked(roomId: Id): boolean;
  getParticipantReadyCount(roomId: Id): number;
  /** 바뀐 방을 스냅샷에 저장하게 표시한다 */
  markDirty(roomId: Id): void;
  /** 마감됐다. 'stage-deadline' 이벤트로 게이트웨이에 알린다 */
  onDeadline(event: { roomId: Id; stage: string; stageSeq: number }): void;
  /** 종료 중이면 새 타이머를 걸지 않는다 */
  isStopping(): boolean;
}

/** 화면에 보낼 타이머 상태 */
export interface StageTimerView {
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
}

export type ExtendResult =
  | 'ok'
  | 'no-timer'
  | 'limit'
  | 'user-limit'
  | 'just-extended'
  | 'just-extended-self'
  | 'locked'
  | 'expired';

/**
 * 단계 마감 타이머. 방의 deadlineAt·stageSeq·연장 기록을 바꾸고, 방마다 setTimeout 핸들 하나를 둔다.
 * 마감 시각과 기록은 방(스냅샷)에 남고, 타이머 핸들은 메모리에만 있다.
 */
export class StageClock {
  /** 방별 마감 타이머 핸들(메모리만) */
  private readonly timers = new Map<Id, NodeJS.Timeout>();

  constructor(
    private readonly settings: StageClockSettings,
    private readonly host: StageClockHost,
  ) {}

  /** 마감 타이머를 거는 단계인지 */
  isTimedStage(stage: string): boolean {
    return (
      this.settings.stageTimerMs !== 0 &&
      stage !== 'waiting' &&
      stage !== 'finish'
    );
  }

  /**
   * 단계의 기본 마감 시간(ms).
   * ROOM_STAGE_TIMER_SECONDS_<STAGE>(예: _LOCATION_VOTE) → ROOM_STAGE_TIMER_SECONDS(모든 단계) → 단계 표 순서로 찾는다.
   * 단계별 값은 길이만 바꾼다(0 이나 빈 값은 무시). 타이머를 끄는 것은 ROOM_STAGE_TIMER_SECONDS=0 뿐이다.
   */
  durationMs(stage: string): number {
    const key = `ROOM_STAGE_TIMER_SECONDS_${stage.toUpperCase().replace(/-/g, '_')}`;
    const own = envSecondsOrUndefined(key);
    if (own !== undefined && own > 0) return own;
    if (this.settings.stageTimerMs !== undefined)
      return this.settings.stageTimerMs;
    return (
      (STAGE_TIMER_DEFAULT_SECONDS[stage] ?? STAGE_TIMER_FALLBACK_SECONDS) *
      1000
    );
  }

  /**
   * 새 단계(또는 같은 단계의 새 라운드)를 시작한다. 단계 번호를 올리고 마감 타이머를 새로 건다.
   * stage-changed 를 보내기 직전에 부른다.
   */
  start(roomId: Id): void {
    const room = this.host.getRoom(roomId);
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
    this.clear(roomId);
    room.deadlineAt = undefined;
    if (this.isTimedStage(room.stage)) {
      const ms = this.durationMs(room.stage);
      room.deadlineAt = Date.now() + ms;
      this.schedule(room, ms);
    }
    this.host.markDirty(roomId);
  }

  /** 마감 타이머를 멈춘다(아무도 없을 때, 마지막 확인 단계에서 마감됐을 때) */
  pause(roomId: Id): void {
    const room = this.host.getRoom(roomId);
    this.clear(roomId);
    if (!room || room.deadlineAt === undefined) return;
    room.deadlineAt = undefined;
    this.host.markDirty(roomId);
  }

  /** 마지막 확인 단계에서 마감됐다. 타이머를 멈추고, 다시 들어와도 새로 걸지 않는다 */
  settle(roomId: Id): void {
    const room = this.host.getRoom(roomId);
    this.pause(roomId);
    if (!room) return;
    room.timerSettled = true;
    this.host.markDirty(roomId);
  }

  /**
   * 마감이 됐는데 모두 준비해 넘어가는 중(잠금)이라 처리하지 못했다. 잠시 뒤 다시 본다.
   * 준비가 풀려 카운트다운이 취소되면 그때 마감을 처리하고, 단계가 넘어갔으면 아무것도 하지 않는다.
   */
  recheckSoon(roomId: Id, ms = 1000): void {
    const room = this.host.getRoom(roomId);
    if (!room || room.deadlineAt === undefined) return;
    this.schedule(room, ms);
  }

  /** 멈춘 타이머를 다시 건다(누가 다시 들어왔을 때). 새로 걸었으면 true */
  resume(roomId: Id): boolean {
    const room = this.host.getRoom(roomId);
    if (!room || room.deadlineAt !== undefined || room.timerSettled)
      return false;
    if (!this.isTimedStage(room.stage) || this.host.isLocked(roomId))
      return false;
    const ms = this.durationMs(room.stage);
    room.deadlineAt = Date.now() + ms;
    this.schedule(room, ms);
    this.host.markDirty(roomId);
    return true;
  }

  /** 지금 단계에서 연장한 횟수. 옛 스냅샷(extended 만 있음)은 다 쓴 것으로 본다 */
  private extendCountOf(room: RoomStore): number {
    if (typeof room.extendCount === 'number') return room.extendCount;
    return room.extended ? this.settings.stageExtendMax : 0;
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
  extend(roomId: Id, userId?: string): ExtendResult {
    const s = this.settings;
    const room = this.host.getRoom(roomId);
    if (!room || room.deadlineAt === undefined) return 'no-timer';
    const now = Date.now();
    if (now >= room.deadlineAt) return 'expired';
    if (this.host.isLocked(roomId)) return 'locked';
    const count = this.extendCountOf(room);
    if (count >= s.stageExtendMax) return 'limit';
    if (
      room.lastExtendAt !== undefined &&
      now - room.lastExtendAt < s.stageExtendGapMs
    )
      return userId !== undefined && room.lastExtendBy === userId
        ? 'just-extended-self'
        : 'just-extended';
    const byUser = room.extendedByUser ?? {};
    if (userId !== undefined && (byUser[userId] ?? 0) >= s.stageExtendPerUser)
      return 'user-limit';
    room.deadlineAt += s.stageExtendMs;
    room.extendCount = count + 1;
    room.extended = room.extendCount >= s.stageExtendMax;
    if (userId !== undefined)
      room.extendedByUser = { ...byUser, [userId]: (byUser[userId] ?? 0) + 1 };
    room.lastExtendAt = now;
    room.lastExtendBy = userId;
    this.schedule(room, room.deadlineAt - now);
    this.host.markDirty(roomId);
    return 'ok';
  }

  /**
   * 3명 이상 방에서 한 명 빼고 모두 준비했으면 남은 시간을 짧게 줄인다. 단계마다 한 번만 한다.
   * 마지막 식당 단계는 마감돼도 자동 확정하지 않으므로 줄이지 않는다. 줄였으면 true.
   */
  shortenForLastOne(roomId: Id): boolean {
    const s = this.settings;
    const room = this.host.getRoom(roomId);
    if (!room || room.deadlineAt === undefined || room.shortened) return false;
    if (s.stageLastOneMs <= 0 || room.stage === 'restaurant') return false;
    const total = room.participants.size;
    if (total < s.stageLastOneMinPeople) return false;
    if (this.host.getParticipantReadyCount(roomId) !== total - 1) return false;
    if (this.host.isLocked(roomId)) return false;
    // 남은 사람이 이 단계에서 직접 시간을 늘렸으면 줄이지 않는다(늘린 시간을 없애지 않는다)
    const last = [...room.participants.values()].find((p) => !p.ready);
    if (last && (room.extendedByUser?.[last.userId] ?? 0) > 0) return false;
    const now = Date.now();
    if (room.deadlineAt - now <= s.stageLastOneMs) return false;
    room.deadlineAt = now + s.stageLastOneMs;
    room.shortened = true;
    // 앞당긴 마감에 맞춰 다시 건다(지금 걸린 타이머는 더 늦게 울린다)
    this.schedule(room, s.stageLastOneMs);
    this.host.markDirty(roomId);
    return true;
  }

  /**
   * 마지막 단계 마감 뒤 유예를 한 번 건다(C-02). 이미 썼거나 끈 설정이면 false.
   * 준비하지 않은 사람 하나가 모두를 막지 않도록, 유예 뒤에는 준비한 사람 기준으로 정한다.
   */
  grantLastStageGrace(roomId: Id): boolean {
    const grace = this.settings.lastStageGraceMs;
    const room = this.host.getRoom(roomId);
    if (!room || room.lastStageGraceUsed || grace <= 0) return false;
    room.lastStageGraceUsed = true;
    room.deadlineAt = Date.now() + grace;
    this.schedule(room, grace);
    this.host.markDirty(roomId);
    return true;
  }

  /** 마감 시각이 지났는지(타이머 콜백이 돌기 전이라도 서버 시각으로 본다) */
  isPastDeadline(roomId: Id, now = Date.now()): boolean {
    const at = this.host.getRoom(roomId)?.deadlineAt;
    return at !== undefined && now >= at;
  }

  /** 화면에 보낼 타이머 상태. 남은 시간은 화면이 serverNow 와 제 시계의 차이로 맞춰 계산한다 */
  view(roomId: Id): StageTimerView {
    const s = this.settings;
    const room = this.host.getRoom(roomId);
    const count = room ? this.extendCountOf(room) : 0;
    const left = Math.max(0, s.stageExtendMax - count);
    const stage = room?.stage ?? 'waiting';
    return {
      stage,
      stageSeq: room?.stageSeq ?? 0,
      deadlineAt: room?.deadlineAt ?? null,
      serverNow: Date.now(),
      // 옛 화면은 extended 가 true 면 연장 버튼을 숨긴다. 남은 횟수가 없을 때만 true
      extended: left === 0,
      extendMs: s.stageExtendMs,
      extendsLeft: left,
      extendMax: s.stageExtendMax,
      // 화면이 내 남은 횟수(한 사람 한도 - 내가 쓴 횟수)를 계산한다
      extendPerUser: s.stageExtendPerUser,
      extendedByUser: { ...(room?.extendedByUser ?? {}) },
      durationMs: this.isTimedStage(stage) ? this.durationMs(stage) : null,
    };
  }

  /** 이 방의 타이머 핸들을 지운다(마감 시각은 그대로) */
  clear(roomId: Id): void {
    const t = this.timers.get(roomId);
    if (t) clearTimeout(t);
    this.timers.delete(roomId);
  }

  /** 모든 방의 타이머 핸들을 지운다(종료할 때) */
  clearAll(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** ms 뒤에 마감을 확인하는 타이머를 건다. 그 사이 단계가 넘어갔으면 아무것도 하지 않는다 */
  schedule(room: RoomStore, ms: number): void {
    this.clear(room.roomId);
    if (this.host.isStopping()) return;
    const { roomId } = room;
    const seq = room.stageSeq ?? 0;
    const t = setTimeout(() => {
      this.timers.delete(roomId);
      const now = this.host.getRoom(roomId);
      // 그 사이 방이 바뀌었거나(해산·재생성) 단계가 넘어갔으면 아무것도 하지 않는다
      if (now !== room || (room.stageSeq ?? 0) !== seq) return;
      if (room.deadlineAt === undefined) return;
      const left = room.deadlineAt - Date.now();
      if (left > 0) return this.schedule(room, left);
      this.host.onDeadline({ roomId, stage: room.stage, stageSeq: seq });
    }, ms);
    t.unref?.();
    this.timers.set(roomId, t);
  }
}
