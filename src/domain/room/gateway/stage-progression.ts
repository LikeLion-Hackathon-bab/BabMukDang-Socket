import type { Server } from 'socket.io';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import {
  AnnouncementStage,
  AnnouncementStageMap,
  InvitationStage,
  InvitationStageMap,
} from 'src/domain/common/types/stage';
import { finalRestaurantOf } from 'src/domain/restaurant/services/restaurant.service';
import { RoomStoreService } from '../services/room.service';
import {
  classifySaveError,
  type MeetingSaveFailReason,
  RoomClosedError,
} from '../services/server.service';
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
import { MeetingResultSaver } from '../services/meeting-result.saver';
import { durationLabel, readyStateOf, stageClockOf } from './stage-view';

/** meeting-save-failed 의 사용자 안내 문구 */
const SAVE_FAIL_MESSAGE: Record<MeetingSaveFailReason, string> = {
  timeout: '저장 응답이 늦어요. 잠시 뒤 다시 준비해 주세요.',
  server: '밥약을 저장하지 못했어요. 잠시 뒤 다시 준비해 주세요.',
  incomplete: '아직 정해지지 않은 항목이 있어요. 확인하고 다시 준비해 주세요.',
  rejected: '지금은 밥약을 저장할 수 없어요. 잠시 후 다시 시도해 주세요.',
};

/**
 * 단계 자동 진행: 모두 준비했을 때와 단계 마감 때 다음 단계로 넘기거나 같은 단계를 다시 한다.
 * 동점·공통 날짜 없음이면 다시 고르게 하고, 두 번째에도 안 정해지면 자동으로 정한다(#187).
 * finish 로 넘어가기 전에는 Spring 에 결과를 저장한다(MeetingResultSaver).
 *
 * 방 저장소의 이벤트('ready-state-completed', 'stage-deadline')를 듣기만 한다.
 * 타이머는 저장소(StageClock)가 가지므로 이 객체는 정리할 것이 없다.
 * 리스너는 저장소 이벤트 객체에 걸려 저장소와 함께 사라진다.
 */
export class StageProgression {
  constructor(
    private readonly roomService: RoomStoreService,
    private readonly logger: WsLogger,
    private readonly results: MeetingResultSaver,
  ) {}

  /** 공고방(announcement:*) 단계 진행을 건다. 네임스페이스마다 한 번 부른다 */
  startAnnouncement(server: Server) {
    this.handleAutoProgress(
      server,
      'announcement:',
      AnnouncementStageMap,
      (roomId) => this.results.saveAnnouncement(server, roomId),
    );
  }

  /** 초대방(invitation:*) 단계 진행을 건다. 네임스페이스마다 한 번 부른다 */
  startInvitation(server: Server) {
    this.handleAutoProgress(
      server,
      'invitation:',
      InvitationStageMap,
      (roomId) => this.results.saveInvitation(server, roomId),
    );
  }

  private readyState(roomId: string, reset = false) {
    return readyStateOf(this.roomService, roomId, reset);
  }

  private stageClock(roomId: string) {
    return stageClockOf(this.roomService, roomId);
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
          server
            .to(roomId)
            .emit('ready-state-changed', this.readyState(roomId));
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
        server
          .to(roomId)
          .emit('ready-state-changed', this.readyState(roomId, true));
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
    server
      .to(roomId)
      .emit('ready-state-changed', this.readyState(roomId, true));
    this.logger.log(
      `Room ${roomId} stays for re-selection at ${retry.retryStage} (${retry.reason} at ${stage})`,
    );
  }
}
