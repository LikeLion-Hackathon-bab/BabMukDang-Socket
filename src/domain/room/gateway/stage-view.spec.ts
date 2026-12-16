import type { RoomStoreService } from '../services/room.service';
import type { StageTimerView } from '../services/stage-clock';
import { durationLabel, readyStateOf, stageClockOf } from './stage-view';

describe('durationLabel', () => {
  it('1분이 안 되면 초만 적는다', () => {
    expect(durationLabel(30_000)).toBe('30초');
    expect(durationLabel(0)).toBe('0초');
  });

  it('딱 떨어지는 분은 분만 적는다', () => {
    expect(durationLabel(60_000)).toBe('1분');
    expect(durationLabel(180_000)).toBe('3분');
  });

  it('분과 초를 같이 적는다', () => {
    expect(durationLabel(90_000)).toBe('1분 30초');
  });

  it('밀리초는 가까운 초로 반올림한다', () => {
    expect(durationLabel(29_600)).toBe('30초');
    expect(durationLabel(59_500)).toBe('1분');
    expect(durationLabel(89_400)).toBe('1분 29초');
  });
});

describe('readyStateOf', () => {
  const getParticipantReadyCount = jest.fn(() => 2);
  const roomService = {
    getParticipantReadyCount,
    getParticipantCount: () => 4,
  } as unknown as RoomStoreService;

  it('준비한 사람 수와 전체 인원을 담는다', () => {
    expect(readyStateOf(roomService, 'room-1')).toEqual({
      readyCount: 2,
      participantCount: 4,
    });
    expect(getParticipantReadyCount).toHaveBeenCalledWith('room-1');
  });

  it('모두의 준비가 풀린 직후에는 준비 수를 0 으로 보낸다', () => {
    expect(readyStateOf(roomService, 'room-1', true)).toEqual({
      readyCount: 0,
      participantCount: 4,
    });
  });
});

describe('stageClockOf', () => {
  const timer: StageTimerView = {
    stage: 'menu',
    stageSeq: 3,
    deadlineAt: 1_700_000_060_000,
    serverNow: 1_700_000_000_000,
    extended: false,
    extendMs: 30_000,
    extendsLeft: 2,
    extendMax: 3,
    extendPerUser: 1,
    extendedByUser: { '7': 1 },
    durationMs: 60_000,
  };
  const getStageTimer = jest.fn(() => timer);
  const roomService = { getStageTimer } as unknown as RoomStoreService;

  it('단계 번호와 마감·연장 정보를 그대로 옮긴다', () => {
    const rest: Partial<StageTimerView> = { ...timer };
    delete rest.stage;
    expect(stageClockOf(roomService, 'room-1')).toEqual(rest);
    expect(getStageTimer).toHaveBeenCalledWith('room-1');
  });

  it('단계 이름은 담지 않는다(stage-changed 가 따로 보낸다)', () => {
    expect(stageClockOf(roomService, 'room-1')).not.toHaveProperty('stage');
  });

  it('마감이 없는 단계는 deadlineAt·durationMs 를 null 로 보낸다', () => {
    const idle = { ...timer, deadlineAt: null, durationMs: null };
    const service = {
      getStageTimer: () => idle,
    } as unknown as RoomStoreService;
    expect(stageClockOf(service, 'room-1')).toMatchObject({
      deadlineAt: null,
      durationMs: null,
    });
  });
});
