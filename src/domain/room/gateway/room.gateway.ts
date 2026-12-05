import { Injectable } from '@nestjs/common';
import { Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { RoomStoreService } from '../services/room.service';
import { Namespace, Server } from 'socket.io';
import {
  AnnouncementStage,
  AnnouncementStageMap,
  InvitationStage,
  InvitationStageMap,
} from 'src/domain/common/types/stage';
import type { ReadyStateDto } from '../dto/request.dto';
import { FinalState } from '../types/room.type';
import {
  classifySaveError,
  MeetingSaveError,
  type MeetingSaveFailReason,
  INVITATION_ROOM_ID,
  RoomClosedError,
  ServerService,
} from '../services/server.service';
import {
  fromOffsetDateTime,
  toKstOffsetDateTime,
} from '../services/meeting-time';
import { isSamePlaceRef, parsePlaceRef } from 'src/domain/common/place-ref';
import {
  checkStageOutcome,
  autoDecide,
  type AutoDecision,
  canAutoDecide,
  canAutoDecideNow,
  STAGE_RETRY_LIMIT,
  AUTO_DECIDE_NEXT_HINT,
  clearUndecidedFinal,
  pickRestaurantByDeadline,
  restaurantDeadlineMessage,
  type StageRetry,
} from '../services/stage-outcome';
import { finalRestaurantOf } from 'src/domain/restaurant/services/restaurant.service';

/** Spring 결과 저장이 받는 이름(앞뒤 공백 제외 1–255자). 아니면 undefined */
export function validName(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length >= 1 && t.length <= 255 ? t : undefined;
}

/** meeting-save-failed 의 사용자 안내 문구 */
const SAVE_FAIL_MESSAGE: Record<MeetingSaveFailReason, string> = {
  timeout: '저장 응답이 늦어요. 잠시 뒤 다시 준비해 주세요.',
  server: '밥약을 저장하지 못했어요. 잠시 뒤 다시 준비해 주세요.',
  incomplete: '아직 정해지지 않은 항목이 있어요. 확인하고 다시 준비해 주세요.',
  rejected: '지금은 밥약을 저장할 수 없어요. 잠시 후 다시 시도해 주세요.',
};

const DISSOLVED_MESSAGE: Record<string, string> = {
  'participant-left': '함께하던 친구가 나가서 대기실이 닫혔어요.',
  'announcement-canceled': '작성자가 공고를 취소해서 대기실이 닫혔어요.',
};

/** 표·선택 이벤트를 받는 단계. 다른 단계에서 오면 거절한다 */
export const STAGE_OF_EVENT: Record<string, string> = {
  'pick-dates': 'date',
  'pick-times': 'time',
  'add-location-candidate': 'location',
  'remove-location': 'location',
  'vote-location': 'location-vote',
  'exclude-menu': 'exclude-menu',
  'pick-menu': 'menu',
  'pick-restaurant': 'restaurant',
  'name-restaurant': 'restaurant',
};

/** extend-stage 를 못 받았을 때 안내 */
const EXTEND_FAIL_MESSAGE: Record<
  | 'no-timer'
  | 'limit'
  | 'user-limit'
  | 'just-extended'
  | 'just-extended-self'
  | 'locked'
  | 'expired',
  string
> = {
  'no-timer': '지금 단계는 시간 제한이 없어요.',
  limit: '이번 단계 연장은 다 썼어요.',
  'user-limit': '이번 단계에서 늘릴 수 있는 횟수를 다 썼어요.',
  'just-extended': '방금 다른 친구가 시간을 늘렸어요.',
  'just-extended-self': '방금 시간을 늘렸어요. 잠시 뒤 다시 눌러 주세요.',
  locked: '모두 준비해서 지금은 늘릴 수 없어요.',
  expired: '시간이 이미 끝났어요.',
};

/** 30초, 1분, 1분 30초 */
const durationLabel = (ms: number): string => {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  if (m === 0) return `${sec}초`;
  return sec === 0 ? `${m}분` : `${m}분 ${sec}초`;
};

/** 재조율 안내에 쓰는 단계 이름(조사 '를'이 붙는다) */
const RECOORDINATE_LABEL: Record<string, string> = {
  date: '날짜',
  'location-vote': '장소',
  'exclude-menu': '못 먹는 메뉴',
  menu: '메뉴',
};

const RECOORDINATE_FAIL_MESSAGE: Record<
  'no-room' | 'invalid' | 'not-before' | 'locked' | 'limit',
  string
> = {
  'no-room': '대기실을 찾지 못했어요.',
  invalid: '돌아갈 수 없는 단계예요.',
  'not-before': '지금보다 앞 단계로만 돌아갈 수 있어요.',
  locked: '모두 준비해서 지금은 돌아갈 수 없어요.',
  limit: '다시 고르기는 대기실마다 3번까지 할 수 있어요.',
};

const REROLL_FAIL_MESSAGE: Record<
  'no-room' | 'not-menu' | 'locked' | 'limit',
  (max: number) => string
> = {
  'no-room': () => '대기실을 찾지 못했어요.',
  'not-menu': () => '메뉴를 고르는 단계에서만 다시 추천받을 수 있어요.',
  locked: () => '모두 준비해서 지금은 다시 추천받을 수 없어요.',
  limit: (max) => `메뉴 다시 추천받기는 대기실마다 ${max}번까지 할 수 있어요.`,
};

@Injectable()
export class RoomHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly roomService: RoomStoreService,
    private readonly serverService: ServerService,
  ) {}

  handleFinalStateResponse(server: Server) {
    const emitter = this.roomService.getEventEmitter();
    emitter.on(
      'final-state-response',
      ({ roomId, finalState }: { roomId: string; finalState: FinalState }) => {
        // 동점·공통 날짜/시간 없음이면 그 단계는 정해지지 않았다. 확정값을 보내지 않는다.
        // 화면은 stage-changed {reason, message} 만 받는다(검증 16 R-2, contracts/socket-followups.md §6)
        const room = this.roomService.getRoom(roomId);
        if (room && checkStageOutcome(room, room.stage)) {
          // 보내지 않은 값이 방에 남으면 잠금 거부·재접속 응답으로 샌다. 바로 비운다(재리뷰 V1-1)
          clearUndecidedFinal(room, room.stage);
          return;
        }
        server.to(roomId).emit('final-state-response', {
          roomId,
          finalState,
        });
      },
    );
  }

  handleReadyState(
    client: Socket,
    payload: ReadyStateDto,
    roomId: string,
    userInfo: UserInfo,
  ) {
    const { isReady } = payload;
    // 화면이 보고 있던 단계 번호가 지금과 다르면(재투표·재조율 전 화면) 그 준비는 받지 않는다.
    // 옛 화면은 번호를 보내지 않는다. 그때는 지금처럼 받는다
    if (this.isStaleSeq(roomId, payload.stageSeq)) {
      this.rejectStale(client, roomId, 'ready-state');
      client.emit('ready-state-changed', {
        readyCount: this.roomService.getParticipantReadyCount(roomId),
        participantCount: this.roomService.getParticipantCount(roomId),
      });
      return;
    }

    const accepted = this.roomService.updateParticipantReadyState(
      roomId,
      userInfo.userId,
      isReady,
    );
    if (!accepted) {
      // 저장 대기 중이라 바꾸지 않았다. 보낸 사람 화면을 서버 상태로 되돌린다.
      client.emit('ready-state-changed', {
        readyCount: this.roomService.getParticipantReadyCount(roomId),
        participantCount: this.roomService.getParticipantCount(roomId),
      });
      return;
    }
    this.logger.log(
      `User ${userInfo.userId} ready state changed to ${isReady} in room ${roomId}`,
    );

    // 다른 참여자들에게 준비 상태 변경 알림 (정확한 네임스페이스로 전송)
    client.nsp.to(roomId).emit('ready-state-changed', {
      readyCount: this.roomService.getParticipantReadyCount(roomId),
      participantCount: this.roomService.getParticipantCount(roomId),
    });
    if (isReady) this.shortenIfLastOne(client.nsp, roomId);

    // 성공 응답
    // client.emit('ready-state-success', {
    //   roomId,
    //   userId: userInfo.userId,
    //   isReady,
    //   timestamp: Date.now(),
    // });
  }
  /**
   * 카운트다운·단계 전이 중에는 표·선택 변경을 받지 않는다(S1).
   * 거부했으면 true. 보낸 사람이 화면을 서버 상태로 되돌릴 수 있게 현재 단계 상태를 다시 보낸다.
   */
  rejectIfLocked(
    client: Socket,
    roomId: string,
    event?: string,
    stageSeq?: unknown,
  ): boolean {
    // 지나간(또는 아직 오지 않은) 단계의 표·선택은 받지 않는다. 받으면 확정된 단계의 표가 바뀌고 방 전체에 방송된다
    const expected = event ? STAGE_OF_EVENT[event] : undefined;
    const stage = this.roomService.getStage(roomId);
    if (expected && stage !== expected) {
      this.logger.log(
        `Rejected ${event} from ${client.id} in room ${roomId}: stage is ${stage}`,
      );
      client.emit('action-rejected', {
        reason: 'stale-stage',
        stage,
        message: '지금 단계에서는 바꿀 수 없어요.',
      });
      this.roomService.getStageState(roomId, client.id);
      return true;
    }
    // 같은 이름 단계라도 이전 라운드(동점 재투표·재조율 전) 화면이 보낸 요청이면 거절한다
    if (this.isStaleSeq(roomId, stageSeq)) {
      this.rejectStale(client, roomId, event);
      return true;
    }
    // 마감 시각이 지났으면 타이머 처리 전이라도 받지 않는다(서버 시각 기준)
    if (
      event &&
      STAGE_OF_EVENT[event] &&
      this.roomService.isPastDeadline(roomId)
    ) {
      this.logger.log(
        `Rejected ${event} from ${client.id} in room ${roomId}: deadline passed`,
      );
      client.emit('action-rejected', {
        reason: 'deadline',
        stage,
        message: '시간이 끝나서 지금은 바꿀 수 없어요.',
      });
      this.roomService.getStageState(roomId, client.id);
      return true;
    }
    if (!this.roomService.isLocked(roomId)) return false;
    this.logger.log(
      `Rejected ${event ?? 'change'} from ${client.id} in locked room ${roomId}`,
    );
    // 거부됐다는 신호와 현재 집계는 보낸 사람에게만 보낸다(재리뷰 R2-8). 전에는 거부마다 방 전체에 방송했다
    // 모양은 다른 action-rejected 와 같은 {reason, stage, message}(리뷰 608d164 N2)
    client.emit('action-rejected', {
      reason: 'locked',
      stage: this.roomService.getStage(roomId),
      message: '모두 준비해서 지금은 바꿀 수 없어요.',
    });
    this.roomService.getStageState(roomId, client.id);
    const final = this.roomService.getFinalState(roomId);
    if (final)
      client.emit('final-state-response', { roomId, finalState: final });
    return true;
  }

  /** stage-changed·stage-timer 에 담는 단계 번호와 마감 정보 */
  stageClock(roomId: string) {
    const t = this.roomService.getStageTimer(roomId);
    return {
      stageSeq: t.stageSeq,
      deadlineAt: t.deadlineAt,
      serverNow: t.serverNow,
      extended: t.extended,
      extendMs: t.extendMs,
      extendsLeft: t.extendsLeft,
      extendMax: t.extendMax,
      extendPerUser: t.extendPerUser,
      extendedByUser: t.extendedByUser,
      durationMs: t.durationMs,
    };
  }

  /** 숫자로 보낸 단계 번호가 지금과 다르면 true. 보내지 않았으면(옛 화면) false */
  private isStaleSeq(roomId: string, stageSeq: unknown): boolean {
    return (
      typeof stageSeq === 'number' &&
      stageSeq !== this.roomService.getStageSeq(roomId)
    );
  }

  private rejectStale(client: Socket, roomId: string, event?: string): void {
    const stage = this.roomService.getStage(roomId);
    this.logger.log(
      `Rejected ${event ?? 'change'} from ${client.id} in room ${roomId}: old stageSeq`,
    );
    client.emit('action-rejected', {
      reason: 'stale-stage',
      stage,
      message: '지금 단계에서는 바꿀 수 없어요.',
    });
    // 화면이 놓친 단계 전환을 따라잡게 지금 상태를 다시 보낸다
    this.sendRoomSnapshot(client, roomId);
  }

  /**
   * 들어온 사람(또는 sync-room 을 보낸 사람)에게 지금 방 상태를 다시 보낸다.
   * 화면이 단계 번호가 건너뛴 것을 보면 이걸로 다시 맞춘다.
   */
  sendRoomSnapshot(client: Socket, roomId: string): void {
    const room = this.roomService.getRoom(roomId);
    if (!room) return;
    // snapshot: 단계가 바뀐 것이 아니라 다시 보낸 것이다. 화면은 번호가 같으면 준비 표시를 풀지 않는다
    client.emit('stage-changed', {
      stage: room.stage,
      updatedAt: Date.now(),
      snapshot: true,
      ...this.stageClock(roomId),
    });
    client.emit('initial-state-response', {
      participants: Array.from(room.participants.values()),
      locationInitial: room.locationInitial,
      meetingAt: room.meetingAt,
    });
    client.emit('final-state-response', { roomId, finalState: room.final });
    client.emit('ready-state-changed', {
      readyCount: this.roomService.getParticipantReadyCount(roomId),
      participantCount: this.roomService.getParticipantCount(roomId),
    });
    this.roomService.getStageState(roomId, client.id);
  }

  /** 누가 들어왔을 때. 아무도 없어서 멈췄던 마감 타이머를 다시 건다 */
  resumeTimerOnConnect(server: Server, roomId: string): void {
    if (this.roomService.resumeStageTimer(roomId))
      server
        .to(roomId)
        .emit('stage-timer', this.roomService.getStageTimer(roomId));
  }

  /**
   * recoordinate: 확정 전에 앞 단계로 돌아가 다시 고른다(E2E-17 재조율).
   * 돌아가면 단계 번호가 올라 옛 화면의 준비(확정)는 받지 않는다.
   */
  handleRecoordinate(
    server: Server,
    client: Socket,
    roomId: string,
    userInfo: UserInfo,
    payload: { stage?: unknown; stageSeq?: unknown },
    order: Record<string, number>,
  ) {
    if (this.isStaleSeq(roomId, payload.stageSeq))
      return this.rejectStale(client, roomId, 'recoordinate');
    const target = typeof payload.stage === 'string' ? payload.stage : '';
    const result = this.roomService.recoordinate(
      roomId,
      target,
      order,
      userInfo.userId,
    );
    if (result !== 'ok') {
      client.emit('action-rejected', {
        reason: `recoordinate-${result}`,
        stage: this.roomService.getStage(roomId),
        message:
          result === 'limit'
            ? `다시 고르기는 대기실마다 ${this.roomService.recoordinateMax}번까지 할 수 있어요.`
            : result === 'user-limit'
              ? `다시 고르기는 한 사람이 ${this.roomService.recoordinatePerUser}번까지 할 수 있어요.`
              : RECOORDINATE_FAIL_MESSAGE[result],
      });
      return;
    }
    const name =
      this.roomService.getParticipants(roomId).get(userInfo.userId)?.username ||
      userInfo.username ||
      '';
    const what = RECOORDINATE_LABEL[target] ?? '앞 단계';
    this.roomService.startStageClock(roomId);
    this.roomService
      .getEventEmitter()
      .emit('request-initial-state', { roomId, stage: target });
    server.to(roomId).emit('stage-changed', {
      stage: target,
      updatedAt: Date.now(),
      reason: 'recoordinate',
      by: name,
      message: name
        ? `${name}님이 ${what}를 다시 고르자고 했어요.`
        : `${what}를 다시 골라요.`,
      ...this.stageClock(roomId),
    });
    server.to(roomId).emit('final-state-response', {
      roomId,
      finalState: this.roomService.getFinalState(roomId),
    });
    server.to(roomId).emit('ready-state-changed', {
      readyCount: 0,
      participantCount: this.roomService.getParticipantCount(roomId),
    });
  }

  /**
   * reroll-menu: 메뉴 단계에서 AI 메뉴를 다시 추천받는다(#155).
   * 같은 단계를 새로 시작한다(단계 번호가 오르고 타이머를 다시 건다). 선택·준비는 풀린다.
   */
  handleRerollMenu(
    server: Server,
    client: Socket,
    roomId: string,
    userInfo: UserInfo,
    stageSeq?: unknown,
  ) {
    if (this.isStaleSeq(roomId, stageSeq))
      return this.rejectStale(client, roomId, 'reroll-menu');
    const result = this.roomService.rerollMenu(roomId);
    if (result !== 'ok') {
      client.emit('action-rejected', {
        reason: `reroll-${result}`,
        stage: this.roomService.getStage(roomId),
        message: REROLL_FAIL_MESSAGE[result](this.roomService.menuRerollMax),
      });
      return;
    }
    const name =
      this.roomService.getParticipants(roomId).get(userInfo.userId)?.username ||
      userInfo.username ||
      '';
    this.roomService.startStageClock(roomId);
    this.roomService
      .getEventEmitter()
      .emit('request-initial-state', { roomId, stage: 'menu' });
    server.to(roomId).emit('stage-changed', {
      stage: 'menu',
      updatedAt: Date.now(),
      reason: 'menu-reroll',
      by: name,
      message: name
        ? `${name}님이 메뉴를 새로 추천받았어요. 다시 골라 주세요.`
        : '메뉴를 새로 추천받았어요. 다시 골라 주세요.',
      rerollsLeft: this.roomService.menuRerollsLeft(roomId),
      ...this.stageClock(roomId),
    });
    server.to(roomId).emit('ready-state-changed', {
      readyCount: 0,
      participantCount: this.roomService.getParticipantCount(roomId),
    });
  }

  /** extend-stage: 지금 단계 마감을 한 번 늘린다 */
  handleExtendStage(
    server: Server,
    client: Socket,
    roomId: string,
    userInfo: UserInfo,
    stageSeq?: unknown,
  ) {
    if (this.isStaleSeq(roomId, stageSeq))
      return this.rejectStale(client, roomId, 'extend-stage');
    const result = this.roomService.extendStage(roomId, userInfo.userId);
    if (result !== 'ok') {
      client.emit('action-rejected', {
        reason: `extend-${result}`,
        stage: this.roomService.getStage(roomId),
        message: EXTEND_FAIL_MESSAGE[result],
      });
      client.emit('stage-timer', this.roomService.getStageTimer(roomId));
      return;
    }
    const name =
      this.roomService.getParticipants(roomId).get(userInfo.userId)?.username ||
      userInfo.username ||
      '';
    this.logger.log(`User ${userInfo.userId} extended stage in room ${roomId}`);
    const timer = this.roomService.getStageTimer(roomId);
    const added = durationLabel(timer.extendMs);
    const rest =
      timer.extendsLeft > 0
        ? `(${timer.extendsLeft}번 더 늘릴 수 있어요)`
        : '(이번 단계 연장은 다 썼어요)';
    server.to(roomId).emit('stage-timer', {
      ...timer,
      extendedBy: name,
      message: name
        ? `${name}님이 시간을 ${added} 늘렸어요. ${rest}`
        : `시간을 ${added} 늘렸어요. ${rest}`,
    });
  }

  /**
   * 3명 이상 방에서 한 명만 남으면 남은 시간을 줄이고 방에 알린다.
   * 누가 남았는지는 말하지 않는다. 남은 사람은 연장을 쓸 수 있다.
   */
  private shortenIfLastOne(server: Server | Namespace, roomId: string) {
    if (!this.roomService.shortenForLastOne(roomId)) return;
    const timer = this.roomService.getStageTimer(roomId);
    this.logger.log(`Shortened stage timer for last one in room ${roomId}`);
    server.to(roomId).emit('stage-timer', {
      ...timer,
      shortened: true,
      message: `한 명만 남아서 남은 시간을 ${durationLabel(this.roomService.stageLastOneMs)}로 줄였어요.`,
    });
  }

  /**
   * 단계 마감. 투표 단계는 낸 표로 넘어가고(안 낸 사람은 기권) 결과가 안 정해지면 같은 단계를 다시 한다.
   * 다음이 저장(finish)인 마지막 단계는 바로 확정하지 않는다. 한 번 유예하고, 유예 뒤에는
   * 절반 이상 준비했고 고른 식당이 있으면 준비한 사람 기준으로 정한다(C-02). 아니면 타이머를 멈추고 안내만 한다.
   * 아무도 연결돼 있지 않으면 넘기지 않고 멈춘다. 누가 들어오면 다시 건다.
   */
  private handleStageDeadline<S extends string>(
    server: Server,
    prefix: string,
    stageMap: Record<S, number>,
  ) {
    const emitter = this.roomService.getEventEmitter();
    emitter.on(
      'stage-deadline',
      ({ roomId, stage }: { roomId: string; stage: S; stageSeq: number }) => {
        if (!roomId.startsWith(prefix)) return;
        if (this.roomService.getStage(roomId) !== stage) return;
        // 모두 준비해 넘어가는 중이면 그쪽이 처리한다. 준비가 풀려 취소될 수 있으니 잠시 뒤 다시 본다
        if (this.roomService.isLocked(roomId)) {
          this.roomService.recheckDeadlineSoon(roomId);
          return;
        }
        if (this.roomService.getConnectionCount(roomId) === 0) {
          this.roomService.pauseStageTimer(roomId);
          this.logger.log(`Paused stage timer in empty room ${roomId}`);
          return;
        }
        const current = stageMap[stage];
        const next = (Object.entries(stageMap) as [S, number][]).find(
          (e) => e[1] === current + 1,
        )?.[0];
        if (next === 'finish') {
          // 준비하지 않은 한 사람이 모두를 막지 않게 한다(C-02). 누가 안 했는지는 밝히지 않는다
          if (this.roomService.grantLastStageGrace(roomId)) {
            server.to(roomId).emit('stage-timer', {
              ...this.roomService.getStageTimer(roomId),
              graced: true,
              message: `시간이 지났어요. ${durationLabel(this.roomService.lastStageGraceMs)} 안에 모두 준비하지 않으면 준비한 사람 기준으로 식당을 정해요.`,
            });
            this.logger.log(`Grace started at last stage in room ${roomId}`);
            return;
          }
          const room = this.roomService.getRoom(roomId);
          const ready = this.roomService.getReadyUserIds(roomId);
          const total = this.roomService.getParticipantCount(roomId);
          const pick = room ? pickRestaurantByDeadline(room, ready) : undefined;
          if (
            room?.lastStageGraceUsed &&
            pick &&
            ready.length > 0 &&
            ready.length * 2 >= total
          ) {
            this.logger.log(
              `Deciding last stage by deadline in room ${roomId} (${ready.length}/${total} ready)`,
            );
            emitter.emit('ready-state-completed', {
              roomId,
              stage,
              byDeadline: true,
            });
            return;
          }
          this.roomService.settleStageTimer(roomId);
          server.to(roomId).emit('stage-timer', {
            ...this.roomService.getStageTimer(roomId),
            expired: true,
            message: pick
              ? '시간이 지났어요. 절반 이상 준비해야 약속이 정해져요.'
              : '시간이 지났어요. 식당을 골라 준비해야 약속이 정해져요.',
          });
          this.logger.log(`Deadline reached at last stage in room ${roomId}`);
          return;
        }
        this.logger.log(`Deadline reached in room ${roomId} (stage ${stage})`);
        server.to(roomId).emit('stage-timer', {
          ...this.roomService.getStageTimer(roomId),
          expired: true,
          message: '시간이 끝나서 지금까지 고른 것으로 정할게요.',
        });
        emitter.emit('ready-state-completed', {
          roomId,
          stage,
          byDeadline: true,
        });
      },
    );
  }

  /**
   * 재접속한 화면은 stage-changed 를 받고 준비를 해제한다. 서버도 맞추고,
   * 준비였던 사람이면 남은 사람들의 준비 수도 갱신한다(S4·S5).
   */
  syncReadyOnReconnect(
    server: Server,
    client: Socket,
    roomId: string,
    userId: string,
  ) {
    const me = this.roomService.getParticipants(roomId).get(userId);
    // 저장 대기 중이면 준비 해제가 거부된다. 실제로 바뀐 경우에만 방 전체에 알린다(재리뷰 R2-7)
    const changed =
      me?.ready === true &&
      this.roomService.updateParticipantReadyState(roomId, userId, false);
    const readyState = {
      readyCount: this.roomService.getParticipantReadyCount(roomId),
      participantCount: this.roomService.getParticipantCount(roomId),
    };
    if (changed) server.to(roomId).emit('ready-state-changed', readyState);
    else client.emit('ready-state-changed', readyState);
  }

  /** 참여 취소·방 해산을 방에 알린다 (contracts/room-leave-events.md) */
  handleRoomLifecycle(server: Server) {
    const emitter = this.roomService.getEventEmitter();
    emitter.on(
      'room-participant-left',
      ({ roomId, userId }: { roomId: string; userId: string }) => {
        void server
          .in(roomId)
          .fetchSockets()
          .then((sockets) => {
            for (const s of sockets)
              if ((s.data as { userId?: string })?.userId === userId) {
                s.emit('room-left', { roomId: roomId.split(':')[1] });
                s.disconnect(true);
              }
          })
          .catch(() => {});
        const participants = Array.from(
          this.roomService.getParticipants(roomId).values(),
        );
        const room = this.roomService.getRoom(roomId);
        server.to(roomId).emit('leave-room', participants);
        // 기존 Client 는 이 응답의 participants 로 명단을 갱신한다(입장 때와 같은 모양)
        server.to(roomId).emit('initial-state-response', {
          participants,
          locationInitial: room?.locationInitial,
          meetingAt: room?.meetingAt,
        });
        server.to(roomId).emit('ready-state-changed', {
          readyCount: 0,
          participantCount: participants.length,
        });
      },
    );
    emitter.on(
      'room-dissolved',
      ({ roomId, reason }: { roomId: string; reason: string }) => {
        server.to(roomId).emit('room-dissolved', {
          roomId: roomId.split(':')[1],
          reason,
          message:
            DISSOLVED_MESSAGE[reason] ??
            '이 대기실은 더 이상 진행할 수 없어요.',
        });
        server.in(roomId).disconnectSockets(true);
      },
    );
  }

  handleInitialStateResponse(server: Server) {
    const emitter = this.roomService.getEventEmitter();
    // 도메인 서비스가 화면에 알릴 일(예: 식당 검색 실패). 방 전체에 action-rejected 모양으로 보낸다
    emitter.on(
      'room-notice',
      ({
        roomId,
        reason,
        stage,
        message,
      }: {
        roomId: string;
        reason: string;
        stage: string;
        message: string;
      }) => {
        server.to(roomId).emit('action-rejected', { reason, stage, message });
      },
    );
    emitter.on(
      'initial-state-response',
      ({
        roomId,
        stage,
        initialState,
        target,
      }: {
        roomId: string;
        stage: AnnouncementStage | InvitationStage;
        initialState: unknown;
        /** 있으면 그 소켓에만 보낸다(재접속, 잠금 거부). 없으면 방 전체 */
        target?: string;
      }) => {
        server.to(target ?? roomId).emit('initial-state-response', {
          roomId,
          stage,
          initialState,
        });
      },
    );
  }
  // 자동 단계 진행: 모든 참여자가 준비 완료 시 다음 단계로 이동
  handleAutoProgressAnnouncement(server: Server) {
    this.handleAutoProgress(
      server,
      'announcement:',
      AnnouncementStageMap,
      (roomId) => this.persistAnnouncementResult(server, roomId),
    );
  }

  handleAutoProgressInvitation(server: Server) {
    this.handleAutoProgress(
      server,
      'invitation:',
      InvitationStageMap,
      (roomId) => this.persistInvitationResult(server, roomId),
    );
  }

  /**
   * 공고·초대 공통 단계 진행.
   * - 늦게 온(이미 지난 단계의) 완료와, Spring 저장을 기다리는 동안 겹친 완료는 무시한다.
   * - finish 로 넘어가기 전에 Spring 저장을 await 한다. 실패하면 단계를 넘기지 않고
   *   meeting-save-failed 를 보내며 준비를 풀어 다시 시도하게 한다.
   * - finish 단계에서 모두 준비하면 meeting-saved 후 방을 지운다.
   */
  private handleAutoProgress<S extends string>(
    server: Server,
    prefix: string,
    stageMap: Record<S, number>,
    persist: (roomId: string) => Promise<void>,
  ) {
    const emitter = this.roomService.getEventEmitter();
    this.handleStageDeadline(server, prefix, stageMap);
    const finalStageNum = Math.max(...Object.values<number>(stageMap));
    const progress = async ({
      roomId,
      stage,
      byDeadline = false,
    }: {
      roomId: string;
      stage: S;
      byDeadline?: boolean;
    }) => {
      if (!roomId.startsWith(prefix)) return;
      if (this.roomService.getStage(roomId) !== stage) {
        this.logger.log(
          `Ignored stale completion for room ${roomId} (stage ${stage})`,
        );
        return;
      }
      if (!this.roomService.beginTransition(roomId)) {
        this.logger.log(
          `Ignored duplicate completion for room ${roomId} (stage ${stage})`,
        );
        return;
      }
      const room = this.roomService.getRoom(roomId);
      try {
        const current = stageMap[stage];
        // 판정과 확정값이 같은 시점의 표를 보도록 지금 다시 계산한다(S1)
        emitter.emit('request-final-state', { roomId, stage });
        const nextStage = (Object.entries(stageMap) as [S, number][]).find(
          (entry) => entry[1] === current + 1,
        )?.[0];

        // F55·F60: 결과가 정해지지 않았으면(동점, 공통 날짜·시간 없음) 다음 단계로 가지 않는다
        const retry = checkStageOutcome(
          this.roomService.getRoom(roomId),
          stage,
        );
        let decided: AutoDecision | undefined;
        // 마지막 단계 유예가 끝나 정하는 경우(C-02): 동점이어도 준비한 사람 표·무작위로 정한다
        if (byDeadline && nextStage === 'finish')
          decided = this.decideLastStageByDeadline(server, roomId);
        if (retry && !decided) {
          decided = this.autoDecideIfRetried(server, roomId, stage, retry);
          if (!decided) {
            this.retryStage(server, roomId, stage, retry);
            return;
          }
        }
        if (current < finalStageNum && nextStage) {
          if (nextStage === 'finish') {
            await persist(roomId);
            // 저장을 기다리는 동안 방이 해산·재생성됐으면 새 방을 건드리지 않는다(S14)
            if (this.roomService.getRoom(roomId) !== room) return;
          }
          this.roomService.setStage(
            roomId,
            nextStage as unknown as AnnouncementStage | InvitationStage,
          );
          emitter.emit('request-initial-state', { roomId, stage: nextStage });
          this.roomService.resetParticipantsReadyState(roomId);
          this.roomService.startStageClock(roomId);
          server.to(roomId).emit('stage-changed', {
            stage: nextStage,
            updatedAt: Date.now(),
            // 자동으로 정했으면 어떻게 정했는지 알린다. 옛 화면은 message 를 안내로 보여 준다(#187)
            ...(decided && {
              decidedBy: decided.decidedBy,
              decidedStage: stage,
              message: decided.message,
            }),
            ...this.stageClock(roomId),
          });
          server.to(roomId).emit('ready-state-changed', {
            readyCount: this.roomService.getParticipantReadyCount(roomId),
            participantCount: this.roomService.getParticipantCount(roomId),
          });
          server
            .to(roomId)
            .emit(
              'participants',
              Array.from(this.roomService.getParticipants(roomId).values()),
            );
          this.logger.log(
            `Room ${roomId} auto-progressed from stage ${current} to ${nextStage}`,
          );
        } else {
          this.logger.log(`Room ${roomId} already at final stage ${current}`);
          server.to(roomId).emit('meeting-saved');
          // 늦게 재접속한 화면이 Forbidden 대신 'room-finished' 를 받게 한다(재리뷰 R2-6)
          this.roomService.markFinished(roomId);
          this.roomService.deleteRoom(roomId);
        }
      } catch (error) {
        if (this.roomService.getRoom(roomId) !== room) return;
        if (error instanceof RoomClosedError) {
          // 공고가 다시 모집 중·없음, 초대가 취소됨·없음, 받지 않는 값: 확정이 아니므로 방을 닫는다
          this.logger.log(
            `Room ${roomId} closed by Spring (${error.status ?? '-'}): ${error.message}`,
          );
          this.roomService.closeRoom(roomId, 'closed-by-server');
          return;
        }
        const failure = classifySaveError(error);
        this.roomService.resetParticipantsReadyState(roomId);
        // 이유와 다시 시도할 수 있는지를 함께 보낸다(리뷰 S7, contracts/socket-followups.md §1)
        server.to(roomId).emit('meeting-save-failed', {
          reason: failure.reason,
          message: SAVE_FAIL_MESSAGE[failure.reason],
          retryable: failure.retryable,
        });
        server.to(roomId).emit('ready-state-changed', {
          readyCount: 0,
          participantCount: this.roomService.getParticipantCount(roomId),
        });
        const line = `Failed to auto progress stage for room ${roomId} (${failure.reason}${
          failure.status ? ' ' + failure.status : ''
        }): ${failure.message}`;
        // 다시 해도 안 되는 실패는 운영자가 봐야 한다. 나머지는 사용자가 다시 시도한다
        if (failure.retryable) this.logger.warn(line);
        else this.logger.error(line);
      } finally {
        if (this.roomService.getRoom(roomId) === room)
          this.roomService.endTransition(roomId);
      }
    };
    emitter.on(
      'ready-state-completed',
      (event: { roomId: string; stage: S; byDeadline?: boolean }) => {
        void progress(event);
      },
    );
  }

  /**
   * 마지막(식당) 단계 유예가 끝났을 때 준비한 사람 기준으로 식당을 정해 확정값에 넣는다(C-02).
   * 유예를 쓰지 않았거나 고른 식당이 없으면 undefined(정하지 않음).
   */
  private decideLastStageByDeadline(
    server: Server,
    roomId: string,
  ): AutoDecision | undefined {
    const room = this.roomService.getRoom(roomId);
    if (!room?.lastStageGraceUsed || !room.restaurant) return undefined;
    const pick = pickRestaurantByDeadline(
      room,
      this.roomService.getReadyUserIds(roomId),
    );
    if (!pick) return undefined;
    room.final.restaurant = finalRestaurantOf(
      room,
      pick.id,
      room.restaurant.pinnedId === pick.id,
      room.restaurant.names?.[pick.id],
    );
    const label = room.final.restaurant.label;
    this.logger.log(
      `Room ${roomId} decided restaurant by deadline (${pick.decidedBy})`,
    );
    server.to(roomId).emit('final-state-response', {
      roomId,
      finalState: room.final,
    });
    return {
      decidedBy: pick.decidedBy,
      label,
      message: restaurantDeadlineMessage(pick.decidedBy, label),
    };
  }

  /**
   * 같은 단계를 이미 한 번 다시 골랐으면 자동으로 정한다(#187).
   * 처음이면 횟수만 세고 undefined(다시 고르기). 정할 후보가 없어도 undefined.
   */
  private autoDecideIfRetried(
    server: Server,
    roomId: string,
    stage: string,
    retry: StageRetry,
  ): AutoDecision | undefined {
    const room = this.roomService.getRoom(roomId);
    if (!room || !canAutoDecide(stage)) return undefined;
    const used = room.stageRetries?.[stage] ?? 0;
    if (used < STAGE_RETRY_LIMIT) {
      room.stageRetries = { ...room.stageRetries, [stage]: used + 1 };
      return undefined;
    }
    const decided = autoDecide(room, stage);
    if (!decided) return undefined;
    this.logger.log(
      `Room ${roomId} auto-decided ${stage} by ${decided.decidedBy} after ${retry.reason}`,
    );
    // 미확정이라 막아 둔 확정값을 이제 보낸다. 판정을 다시 거치면 동점이라 또 막힌다
    server.to(roomId).emit('final-state-response', {
      roomId,
      finalState: room.final,
    });
    return decided;
  }

  private retryStage(
    server: Server,
    roomId: string,
    stage: string,
    retry: StageRetry,
  ) {
    const room = this.roomService.getRoom(roomId);
    if (!room) return;
    // 같은 단계를 다시 고를 때만 다음에 자동으로 정한다. 시간→날짜로 돌아가면 약속하지 않는다
    const autoNext =
      retry.retryStage === stage &&
      canAutoDecide(stage) &&
      (room.stageRetries?.[stage] ?? 0) >= STAGE_RETRY_LIMIT &&
      canAutoDecideNow(room, stage);
    if (retry.retryStage === stage) {
      // 같은 단계 재투표: 동점 첫 후보로 계산된 확정값을 남기지 않는다(후속 리뷰 FU-16)
      if (stage === 'date') room.final.date = '';
      else clearUndecidedFinal(room, stage);
    } else {
      // 공통 시간 없음 → 날짜부터 다시. 날짜 선택은 남겨 고칠 수 있게, 시간 선택·확정값은 비운다
      room.time = undefined;
      room.final.time = '';
      room.final.date = '';
      this.roomService.setStage(
        roomId,
        retry.retryStage as AnnouncementStage | InvitationStage,
      );
    }
    this.roomService.resetParticipantsReadyState(roomId);
    this.roomService
      .getEventEmitter()
      .emit('request-initial-state', { roomId, stage: retry.retryStage });
    // 같은 단계를 다시 해도 새 라운드다. 단계 번호를 올리고 마감을 새로 건다
    this.roomService.startStageClock(roomId);
    server.to(roomId).emit('stage-changed', {
      stage: retry.retryStage,
      updatedAt: Date.now(),
      reason: retry.reason,
      message: autoNext
        ? `${retry.message} ${AUTO_DECIDE_NEXT_HINT}`
        : retry.message,
      // 다음 마감에도 안 정해지면 자동으로 정한다(#187)
      ...(autoNext && { autoDecideNext: true }),
      ...this.stageClock(roomId),
    });
    server.to(roomId).emit('ready-state-changed', {
      readyCount: 0,
      participantCount: this.roomService.getParticipantCount(roomId),
    });
    this.logger.log(
      `Room ${roomId} stays for re-selection at ${retry.retryStage} (${retry.reason} at ${stage})`,
    );
  }

  /**
   * Spring 이 이미 다른 값으로 확정했다고 하면(409 data) 그 값을 방 확정값으로 맞춘다.
   * 저장된 장소 참조가 있으면 그 참조를 쓰고, 옛 값이라 글자만 있으면 글자만 둔다(#176).
   * 같은 카카오 id 면 바꾸지 않는다.
   */
  private adoptRestaurant(
    final: FinalState,
    label: string,
    rawRef: unknown,
  ): boolean {
    const ref = parsePlaceRef(rawRef);
    const current = final.restaurant;
    if (current?.label === label && current.ref?.placeId === ref?.placeId)
      return false;
    final.restaurant = { id: ref?.placeId ?? '', label, ...(ref && { ref }) };
    return true;
  }

  /** 초대 409: 저장된 장소. 같은 카카오 id 의 후보가 있으면 그 후보를 통째로 쓴다(리뷰 S6) */
  private adoptLocation(
    roomId: string,
    final: FinalState,
    label: string,
    rawRef: unknown,
  ): boolean {
    const ref = parsePlaceRef(rawRef);
    const current = final.location;
    if (current?.label === label && current.ref.placeId === ref?.placeId)
      return false;
    const store = this.roomService.getRoom(roomId)?.location;
    const known = ref
      ? Array.from(store?.candidates.values() ?? []).find((c) =>
          isSamePlaceRef(c.ref, ref),
        )
      : undefined;
    // 참조가 없는 옛 값은 글자만 둔다. 화면은 글자를 보이고 지도는 그리지 않는다
    final.location = known ?? { id: '', label, ref: ref ?? { query: label } };
    return true;
  }

  /**
   * 초대 409: 저장된 시각을 방의 날짜·시간 형식에 맞춘다(재리뷰 R2-13).
   * 날짜는 방이 쓰던 형식('YYYY-MM-DD' 또는 'YY. MM. DD')을 따르고, 시간은 그 시각으로
   * 시작하는 선택지('HH:mm–HH:mm')가 있으면 그 범위를 쓴다.
   */
  private adoptMeetingAt(
    roomId: string,
    final: FinalState,
    storedAt: string,
  ): boolean {
    const when = fromOffsetDateTime(storedAt);
    if (!when) return false;
    const [yy, mm, dd] = when.date.split('. ');
    const date = /^\d{4}-\d{2}-\d{2}/.test(final.date ?? '')
      ? `20${yy}-${mm}-${dd}`
      : when.date;
    const picked = Array.from(
      this.roomService.getRoom(roomId)?.time?.pickedByUser.values() ?? [],
    ).flat();
    const range = picked.find((t) =>
      new RegExp(`^${when.time}\\s*[–-]`).test(t),
    );
    final.date = date;
    // 보낸 시간 범위가 같은 시각으로 시작하면(날짜만 달랐음) 합의된 범위를 그대로 둔다(후속 리뷰 FU-9)
    if (!new RegExp(`^${when.time}(\\s*[–-]|$)`).test(final.time ?? ''))
      final.time = range ?? when.time;
    return true;
  }

  private async persistAnnouncementResult(server: Server, roomId: string) {
    const final = this.roomService.getFinalState(roomId);
    const restaurant = validName(final?.restaurant?.label);
    if (!final || !restaurant)
      throw new MeetingSaveError(
        'incomplete',
        'A confirmed restaurant is required',
      );
    const room = this.roomService.getRoom(roomId);
    const sent = structuredClone(final.restaurant);
    const stored = await this.serverService.saveConfirmedRestaurant(
      roomId.slice('announcement:'.length),
      restaurant,
      final.restaurant?.ref,
    );
    // 기다리는 동안 해산·재시드됐으면 옛 값(409 채택값 포함)을 새 방에 방송하지 않는다(재리뷰 R2-1)
    if (this.roomService.getRoom(roomId) !== room) return;
    // 보낸 값으로 고정한다. 기다리는 동안 바뀌었으면 Spring 에 저장된 값으로 되돌려 알린다(S1)
    const drifted = JSON.stringify(final.restaurant) !== JSON.stringify(sent);
    final.restaurant = sent;
    if (
      stored?.restaurant &&
      this.adoptRestaurant(final, stored.restaurant, stored.restaurantRef)
    ) {
      this.logger.log(
        `Room ${roomId} adopted stored restaurant from Spring (409)`,
      );
      server
        .to(roomId)
        .emit('final-state-response', { roomId, finalState: final });
    } else if (drifted) {
      server
        .to(roomId)
        .emit('final-state-response', { roomId, finalState: final });
    }
  }

  private async persistInvitationResult(server: Server, roomId: string) {
    const id = roomId.slice('invitation:'.length);
    // 숫자(1:1)나 g+숫자(그룹)가 아닌 초대 id 는 Spring 에 보내도 404/400 이다. 방을 닫는다
    if (!INVITATION_ROOM_ID.test(id))
      throw new RoomClosedError(`Invalid invitation id ${id}`, 400);
    const final = this.roomService.getFinalState(roomId);
    const meetingAt = toKstOffsetDateTime(final?.date, final?.time);
    // Spring 은 1–255자만 받는다(400 → 방 닫힘). 보내기 전에 걸러 incomplete 로 다시 고르게 한다(FU-8)
    const location = validName(final?.location?.label);
    const restaurant = validName(final?.restaurant?.label);
    if (!final || !meetingAt || !location || !restaurant)
      throw new MeetingSaveError(
        'incomplete',
        `Invitation result is incomplete (meetingAt=${meetingAt}, location=${location}, restaurant=${restaurant})`,
      );
    const room = this.roomService.getRoom(roomId);
    const sent = structuredClone({
      date: final.date,
      time: final.time,
      location: final.location,
      restaurant: final.restaurant,
    });
    const stored = await this.serverService.saveInvitationResult(id, {
      meetingAt,
      location,
      restaurant,
      ...(final.location?.ref && { locationRef: final.location.ref }),
      ...(final.restaurant?.ref && { restaurantRef: final.restaurant.ref }),
    });
    if (this.roomService.getRoom(roomId) !== room) return;
    // 보낸 값으로 고정한다(S1)
    let changed =
      JSON.stringify({
        date: final.date,
        time: final.time,
        location: final.location,
        restaurant: final.restaurant,
      }) !== JSON.stringify(sent);
    Object.assign(final, sent);
    if (!stored) {
      if (changed)
        server
          .to(roomId)
          .emit('final-state-response', { roomId, finalState: final });
      return;
    }
    if (stored.restaurant)
      changed =
        this.adoptRestaurant(final, stored.restaurant, stored.restaurantRef) ||
        changed;
    if (stored.location)
      changed =
        this.adoptLocation(
          roomId,
          final,
          stored.location,
          stored.locationRef,
        ) || changed;
    if (
      stored.meetingAt &&
      Date.parse(stored.meetingAt) !== Date.parse(meetingAt)
    )
      changed = this.adoptMeetingAt(roomId, final, stored.meetingAt) || changed;
    if (changed) {
      this.logger.log(`Room ${roomId} adopted stored result from Spring (409)`);
      server
        .to(roomId)
        .emit('final-state-response', { roomId, finalState: final });
    }
  }
}
