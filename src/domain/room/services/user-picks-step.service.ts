import { Injectable, Logger } from '@nestjs/common';
import { BaseService } from 'src/domain/common/base.service';
import type { Id } from 'src/domain/common/types';
import {
  AnnouncementStage,
  InvitationStage,
} from 'src/domain/common/types/stage';
import { RoomStoreService } from './room.service';

/** 사람마다 고른 값 목록(날짜 목록, 시간 구간 목록) */
export interface UserPicks {
  pickedByUser: Map<Id, string[]>;
}

/** 사람마다 값을 고르는 초대방 단계. 방에 같은 이름의 칸(room.date, room.time)이 있다 */
export type UserPicksStage = 'date' | 'time';

/**
 * 날짜·시간 고르기 단계의 공통 처리.
 * - 단계에 들어오면 initial-state-response 로 지금까지 고른 값을 보낸다
 * - 모두 준비하면 calculateFinal 로 확정값을 계산해 final-state-response 로 보낸다
 * 하위 클래스는 단계 이름, 응답 필드 이름, 다음 단계, 확정값 계산만 정한다.
 */
@Injectable()
export abstract class UserPicksStepService extends BaseService<UserPicks> {
  protected abstract readonly stage: UserPicksStage;
  /** 응답 항목에서 고른 값 목록의 필드 이름(dates, times) */
  protected abstract readonly field: string;
  protected abstract readonly nextStage: InvitationStage;
  private readonly logger = new Logger(this.constructor.name);

  /** 모두가 고른 값으로 확정값을 계산한다. 정할 수 없으면 undefined */
  protected abstract calculateFinal(roomId: string): string | undefined;

  constructor(readonly roomStore: RoomStoreService) {
    super(roomStore);
    const emitter = this.roomStore.getEventEmitter();
    emitter.on(
      'request-initial-state',
      ({
        roomId,
        stage,
        target,
      }: {
        roomId: string;
        stage: InvitationStage;
        target?: string;
      }) => {
        if (stage !== this.stage) return;
        this.logger.log(`Initialized ${this.stage} state for room ${roomId}`);
        emitter.emit('initial-state-response', {
          roomId,
          target,
          stage: this.stage,
          initialState: this.serialize(
            this.getStepState(roomId) ?? this.initializeStep(roomId),
          ),
        });
      },
    );
    emitter.on(
      'request-final-state',
      ({
        roomId,
        stage,
      }: {
        roomId: string;
        stage: AnnouncementStage | InvitationStage;
      }) => {
        if (stage !== this.stage) return;
        const value = this.calculateFinal(roomId);
        const finalState = this.roomStore.getFinalState(roomId);
        if (!finalState) return;
        finalState[this.stage] = value ?? '';
        emitter.emit('final-state-response', {
          roomId,
          finalState,
        });
      },
    );
  }

  getStepState(roomId: string): UserPicks | undefined {
    return this.roomStore.getRoom(roomId)?.[this.stage];
  }

  updateStepState(
    roomId: string,
    updateFn: (state: UserPicks) => void,
  ): UserPicks {
    const room = this.roomStore.getRoom(roomId);
    if (!room) this.throwError('Room not found', roomId);
    const state = (room[this.stage] ??= this.createInitialState());
    updateFn(state);
    this.bumpVersion(roomId);
    return state;
  }

  validateTransition(
    roomId: string,
    fromStage: AnnouncementStage | InvitationStage,
    toStage: AnnouncementStage | InvitationStage,
  ): boolean {
    return fromStage === this.stage && toStage === this.nextStage;
  }

  initializeStep(roomId: string): UserPicks {
    const room = this.roomStore.getRoom(roomId);
    if (!room) this.throwError('Room not found', roomId);
    const init = this.createInitialState();
    room[this.stage] = init;
    return init;
  }

  resetStep(roomId: string): void {
    const room = this.roomStore.getRoom(roomId);
    if (!room) return;
    room[this.stage] = this.createInitialState();
    this.bumpVersion(roomId);
  }

  validateStepState(_roomId: string): boolean {
    void _roomId;
    return true;
  }

  /** PICK_DATES·PICK_TIMES: {userId, dates|times: string[]} 모양인지 */
  validateBusinessRules(
    _roomId: string,
    action: string,
    payload: unknown,
  ): boolean {
    if (action !== `PICK_${this.field.toUpperCase()}`) return false;
    if (typeof payload !== 'object' || payload === null) return false;
    const p = payload as Record<string, unknown>;
    if (typeof p.userId !== 'string') return false;
    const values = p[this.field];
    return (
      Array.isArray(values) &&
      values.every((v): v is string => typeof v === 'string')
    );
  }

  /** 이 사람이 고른 값 전체를 바꾼다(같은 값은 한 번만) */
  pickMany(roomId: string, userId: string, values: string[]) {
    this.updateStepState(roomId, (state) => {
      state.pickedByUser.set(userId, Array.from(new Set(values)));
    });
  }

  /** 화면에 보낼 모양: [{userId, dates|times}] */
  getSerialized(roomId: string) {
    const state = this.getStepState(roomId);
    return state ? this.serialize(state) : [];
  }

  private serialize(state: UserPicks) {
    return Array.from(state.pickedByUser.entries()).map(([userId, values]) => ({
      userId,
      [this.field]: values,
    }));
  }

  private createInitialState(): UserPicks {
    return { pickedByUser: new Map() };
  }
}
