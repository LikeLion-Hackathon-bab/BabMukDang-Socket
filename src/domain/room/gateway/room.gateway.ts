import { Injectable } from '@nestjs/common';
import { Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { RoomStoreService } from '../services/room.service';
import { Namespace, Server } from 'socket.io';
import type {
  AnnouncementStage,
  InvitationStage,
} from 'src/domain/common/types/stage';
import type { ReadyStateDto } from '../dto/request.dto';
import { FinalState } from '../types/room.type';
import { ServerService } from '../services/server.service';
import { rejectAction } from 'src/domain/common/ws-payload';
import {
  checkStageOutcome,
  clearUndecidedFinal,
} from '../services/stage-outcome';
import { MeetingResultSaver } from '../services/meeting-result.saver';
import { StageProgression } from './stage-progression';
import { durationLabel, readyStateOf, stageClockOf } from './stage-view';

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

/** 재조율 안내에 쓰는 단계 이름(조사 '를'이 붙는다) */
const RECOORDINATE_LABEL: Record<string, string> = {
  date: '날짜',
  'location-vote': '장소',
  'exclude-menu': '못 먹는 메뉴',
  menu: '메뉴',
};

/** 지난 단계(또는 옛 단계 번호) 화면이 보낸 요청을 거절할 때 */
const STALE_STAGE_MESSAGE = '지금 단계에서는 바꿀 수 없어요.';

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
  /** 모두 준비·마감 때 단계 넘기기(다시 고르기·자동 결정·결과 저장 포함) */
  private readonly progression: StageProgression;

  constructor(
    private readonly logger: WsLogger,
    private readonly roomService: RoomStoreService,
    serverService: ServerService,
  ) {
    this.progression = new StageProgression(
      roomService,
      logger,
      new MeetingResultSaver(roomService, serverService, logger),
    );
  }

  /** ready-state-changed 값. reset 이면 모두의 준비가 풀린 직후라 0 으로 보낸다 */
  private readyState(roomId: string, reset = false) {
    return readyStateOf(this.roomService, roomId, reset);
  }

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
      client.emit('ready-state-changed', this.readyState(roomId));
      return;
    }

    const accepted = this.roomService.updateParticipantReadyState(
      roomId,
      userInfo.userId,
      isReady,
    );
    if (!accepted) {
      // 저장 대기 중이라 바꾸지 않았다. 보낸 사람 화면을 서버 상태로 되돌린다.
      client.emit('ready-state-changed', this.readyState(roomId));
      return;
    }
    this.logger.debug(
      `User ${userInfo.userId} ready state changed to ${isReady} in room ${roomId}`,
    );

    // 다른 참여자들에게 준비 상태 변경 알림 (정확한 네임스페이스로 전송)
    client.nsp.to(roomId).emit('ready-state-changed', this.readyState(roomId));
    if (isReady) this.shortenIfLastOne(client.nsp, roomId);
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
      rejectAction(client, 'stale-stage', stage, STALE_STAGE_MESSAGE);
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
      rejectAction(
        client,
        'deadline',
        stage,
        '시간이 끝나서 지금은 바꿀 수 없어요.',
      );
      this.roomService.getStageState(roomId, client.id);
      return true;
    }
    if (!this.roomService.isLocked(roomId)) return false;
    this.logger.log(
      `Rejected ${event ?? 'change'} from ${client.id} in locked room ${roomId}`,
    );
    // 거부됐다는 신호와 현재 집계는 보낸 사람에게만 보낸다(재리뷰 R2-8). 전에는 거부마다 방 전체에 방송했다
    // 모양은 다른 action-rejected 와 같은 {reason, stage, message}(리뷰 608d164 N2)
    rejectAction(
      client,
      'locked',
      this.roomService.getStage(roomId),
      '모두 준비해서 지금은 바꿀 수 없어요.',
    );
    this.roomService.getStageState(roomId, client.id);
    const final = this.roomService.getFinalState(roomId);
    if (final)
      client.emit('final-state-response', { roomId, finalState: final });
    return true;
  }

  /** stage-changed·stage-timer 에 담는 단계 번호와 마감 정보 */
  stageClock(roomId: string) {
    return stageClockOf(this.roomService, roomId);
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
    rejectAction(client, 'stale-stage', stage, STALE_STAGE_MESSAGE);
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
    client.emit('ready-state-changed', this.readyState(roomId));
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
      rejectAction(
        client,
        `recoordinate-${result}`,
        this.roomService.getStage(roomId),
        result === 'limit'
          ? `다시 고르기는 대기실마다 ${this.roomService.recoordinateMax}번까지 할 수 있어요.`
          : result === 'user-limit'
            ? `다시 고르기는 한 사람이 ${this.roomService.recoordinatePerUser}번까지 할 수 있어요.`
            : RECOORDINATE_FAIL_MESSAGE[result],
      );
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
    server
      .to(roomId)
      .emit('ready-state-changed', this.readyState(roomId, true));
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
      rejectAction(
        client,
        `reroll-${result}`,
        this.roomService.getStage(roomId),
        REROLL_FAIL_MESSAGE[result](this.roomService.menuRerollMax),
      );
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
    server
      .to(roomId)
      .emit('ready-state-changed', this.readyState(roomId, true));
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
      rejectAction(
        client,
        `extend-${result}`,
        this.roomService.getStage(roomId),
        EXTEND_FAIL_MESSAGE[result],
      );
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
    const readyState = this.readyState(roomId);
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
  /** 모두 준비하면 다음 단계로 넘긴다. 처리는 StageProgression 이 한다 */
  handleAutoProgressAnnouncement(server: Server) {
    this.progression.startAnnouncement(server);
  }

  handleAutoProgressInvitation(server: Server) {
    this.progression.startInvitation(server);
  }
}
