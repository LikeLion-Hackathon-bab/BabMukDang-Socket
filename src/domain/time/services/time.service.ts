import { Injectable, Logger } from '@nestjs/common';
import { BaseService } from 'src/domain/common/base.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { TimeStore } from '../types/time.type';
import { dropPastPart, pastCutoffMinutes } from './past-time';
import {
  AnnouncementStage,
  InvitationStage,
} from 'src/domain/common/types/stage';

@Injectable()
export class TimeService extends BaseService<TimeStore> {
  private readonly logger = new Logger(TimeService.name);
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
        if (stage !== 'time') return;
        this.logger.log(`Initialized time state for room ${roomId}`);
        emitter.emit('initial-state-response', {
          roomId,
          target,
          stage: 'time',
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
        if (stage !== 'time') return;
        const finalTime = this.calculateFinalTime(roomId);
        const finalState = this.roomStore.getFinalState(roomId);
        if (!finalState) return;
        finalState.time = finalTime ?? '';
        emitter.emit('final-state-response', {
          roomId,
          finalState,
        });
      },
    );
  }

  getStepState(roomId: string): TimeStore | undefined {
    const room = this.roomStore.getRoom(roomId);
    if (!room) return undefined;
    if (room.time === undefined) return undefined;
    return room.time;
  }

  updateStepState(
    roomId: string,
    updateFn: (state: TimeStore) => void,
  ): TimeStore {
    const room = this.roomStore.getRoom(roomId);
    if (!room) this.throwError('Room not found', roomId);
    if (room.time === undefined) {
      room.time = this.createInitialState();
    }
    updateFn(room.time);
    this.bumpVersion(roomId);
    return room.time;
  }

  validateTransition(
    roomId: string,
    fromStage: AnnouncementStage | InvitationStage,
    toStage: AnnouncementStage | InvitationStage,
  ): boolean {
    return fromStage === 'time' && toStage === 'location';
  }

  initializeStep(roomId: string): TimeStore {
    const room = this.roomStore.getRoom(roomId);
    if (!room) this.throwError('Room not found', roomId);
    const init = this.createInitialState();
    room.time = init;
    return init;
  }

  resetStep(roomId: string): void {
    const room = this.roomStore.getRoom(roomId);
    if (!room) return;
    room.time = this.createInitialState();
    this.bumpVersion(roomId);
  }

  validateStepState(_roomId: string): boolean {
    void _roomId;
    return true;
  }

  validateBusinessRules(
    roomId: string,
    action: string,
    payload: unknown,
  ): boolean {
    switch (action) {
      case 'PICK_TIMES': {
        if (typeof payload !== 'object' || payload === null) return false;
        const p = payload as { userId?: unknown; times?: unknown };
        if (typeof p.userId !== 'string') return false;
        const timesUnknown: unknown = p.times;
        if (!Array.isArray(timesUnknown)) return false;
        return (timesUnknown as unknown[]).every(
          (t): t is string => typeof t === 'string',
        );
      }
      default:
        return false;
    }
  }

  private createInitialState(): TimeStore {
    return {
      pickedByUser: new Map(),
    };
  }

  pickMany(roomId: string, userId: string, times: string[]) {
    this.updateStepState(roomId, (state) => {
      state.pickedByUser.set(userId, Array.from(new Set(times)));
    });
  }

  getSerialized(roomId: string) {
    const state = this.getStepState(roomId);
    return state ? this.serialize(state) : [];
  }

  private serialize(state: TimeStore) {
    return Array.from(state.pickedByUser.entries()).map(([userId, times]) => ({
      userId,
      times,
    }));
  }

  /**
   * 모든 유저가 선택한 시간 구간의 교집합 중 가장 이른 시작 시간을 반환합니다.
   * 시간 형식: 'HH:mm–HH:mm'.
   */
  calculateFinalTime(roomId: string): string | undefined {
    const state = this.getStepState(roomId);
    if (!state) return undefined;
    const allRanges = Array.from(state.pickedByUser.values());
    if (allRanges.length === 0) return undefined;

    // 유저별 문자열 배열을 [startMin, endMin][]로 파싱
    const parseRange = (r: unknown): [number, number] | null => {
      // 검사 전에 저장된 값이 문자열이 아니어도 계산이 멈추지 않게 건너뛴다
      if (typeof r !== 'string') return null;
      const [s, e] = r.split(/\s*[–-]\s*/);
      if (!s || !e) return null;
      const [sh, sm] = s.split(':').map((v) => parseInt(v, 10));
      const [eh, em] = e.split(':').map((v) => parseInt(v, 10));
      if (
        Number.isNaN(sh) ||
        Number.isNaN(sm) ||
        Number.isNaN(eh) ||
        Number.isNaN(em)
      )
        return null;
      return [sh * 60 + sm, eh * 60 + em];
    };

    const parsedByUser: [number, number][][] = allRanges.map((arr) =>
      (arr ?? [])
        .map(parseRange)
        .filter((x): x is [number, number] => !!x)
        .sort((a, b) => a[0] - b[0]),
    );

    // 사람마다 고른 구간들을 합집합으로 정리한 뒤, 사람끼리 실제 교집합을 구한다.
    // 전에는 사람마다 [가장 이른 시작, 가장 늦은 끝] 한 구간으로 뭉쳐, 떨어진 두 시간대를 고른 사람이
    // 안 되는 시간이 확정됐다(socket-tests D1). 교집합이 없으면 undefined → no-common-time 으로 날짜부터 다시.
    const union = (ranges: [number, number][]): [number, number][] => {
      const out: [number, number][] = [];
      for (const [s, e] of ranges) {
        if (e <= s) continue;
        const last = out[out.length - 1];
        if (last && s <= last[1]) last[1] = Math.max(last[1], e);
        else out.push([s, e]);
      }
      return out;
    };
    const intersect = (
      x: [number, number][],
      y: [number, number][],
    ): [number, number][] => {
      const out: [number, number][] = [];
      let i = 0;
      let j = 0;
      while (i < x.length && j < y.length) {
        const s = Math.max(x[i][0], y[j][0]);
        const e = Math.min(x[i][1], y[j][1]);
        if (s < e) out.push([s, e]);
        if (x[i][1] < y[j][1]) i++;
        else j++;
      }
      return out;
    };
    let common: [number, number][] | undefined;
    for (const ranges of parsedByUser) {
      const mine = union(ranges);
      if (mine.length === 0) return undefined;
      common = common ? intersect(common, mine) : mine;
      if (common.length === 0) return undefined;
    }
    if (!common || common.length === 0) return undefined;
    // 확정 날짜가 오늘이면 이미 지난 부분은 빼고 고른다. 화면에 오래 머문 사이 지난 칸이 남아 있어도
    // 확정하자마자 '지난 약속'이 되지 않게 한다. 남는 구간이 없으면 공통 시간 없음으로 날짜부터 다시.
    common = dropPastPart(
      common,
      pastCutoffMinutes(this.roomStore.getFinalState(roomId)?.date),
    );
    if (common.length === 0) return undefined;
    // 가장 이른 공통 구간
    const [startMax, endMin] = common[0];

    const hh = String(Math.floor(startMax / 60)).padStart(2, '0');
    const mm = String(startMax % 60).padStart(2, '0');
    const eeH = String(Math.floor(endMin / 60)).padStart(2, '0');
    const eeM = String(endMin % 60).padStart(2, '0');
    return `${hh}:${mm}–${eeH}:${eeM}`;
  }
}
