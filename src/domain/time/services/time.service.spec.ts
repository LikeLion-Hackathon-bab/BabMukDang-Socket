import { TimeService } from './time.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';

/** 초대방 시간 확정: 사람마다 고른 구간의 실제 교집합 중 가장 이른 구간(socket-tests D1) */
describe('TimeService.calculateFinalTime', () => {
  const quiet = { log: () => {}, error: () => {}, warn: () => {} };
  function finalTime(picks: Record<string, string[]>) {
    const store = new RoomStoreService(quiet as never, {} as never);
    const svc = new TimeService(store);
    const roomId = 'invitation:1';
    store.ensureRoom(roomId);
    for (const [u, t] of Object.entries(picks)) svc.pickMany(roomId, u, t);
    return svc.calculateFinalTime(roomId);
  }

  it('12–14 와 13–15 → 13:00–14:00 (F61)', () => {
    expect(finalTime({ a: ['12:00–14:00'], b: ['13:00–15:00'] })).toBe(
      '13:00–14:00',
    );
  });
  it('A 12–13·17–18, B 15–16 → 공통 없음 (D1)', () => {
    expect(
      finalTime({
        a: ['12:00–13:00', '17:00–18:00'],
        b: ['15:00–16:00'],
        c: ['09:00–21:00'],
      }),
    ).toBeUndefined();
  });
  it('겹치는 곳이 여럿이면 가장 이른 구간', () => {
    expect(
      finalTime({
        a: ['17:00–19:00', '11:00–13:00'],
        b: ['12:00–18:00'],
      }),
    ).toBe('12:00–13:00');
  });
  it('한 사람의 붙은 구간은 이어서 본다', () => {
    expect(
      finalTime({
        a: ['12:00–13:00', '13:00–14:00'],
        b: ['12:30–13:30'],
      }),
    ).toBe('12:30–13:30');
  });
  it('끝에서 맞닿기만 하면 공통 없음, 아무도 안 골랐으면 undefined', () => {
    expect(
      finalTime({ a: ['12:00–13:00'], b: ['13:00–14:00'] }),
    ).toBeUndefined();
    expect(finalTime({ a: [], b: ['13:00–14:00'] })).toBeUndefined();
  });
});
