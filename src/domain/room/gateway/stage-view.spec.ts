import type { RoomStoreService } from '../services/room.service';
import { durationLabel, readyStateOf } from './stage-view';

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
