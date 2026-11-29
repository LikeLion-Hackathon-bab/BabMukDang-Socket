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

/** 확정 날짜가 오늘이면 지난 부분은 확정하지 않는다(F62) */
describe('TimeService.calculateFinalTime 지난 시각', () => {
  const quiet = { log: () => {}, error: () => {}, warn: () => {} };
  afterEach(() => jest.useRealTimers());
  function finalTime(date: string, picks: Record<string, string[]>) {
    const store = new RoomStoreService(quiet as never, {} as never);
    const svc = new TimeService(store);
    const roomId = 'invitation:1';
    store.ensureRoom(roomId);
    store.getFinalState(roomId)!.date = date;
    for (const [u, t] of Object.entries(picks)) svc.pickMany(roomId, u, t);
    return svc.calculateFinalTime(roomId);
  }

  it('오늘 13:10 KST 에 공통 12:00–14:00 → 13:30–14:00', () => {
    jest.useFakeTimers({ now: Date.parse('2026-11-29T04:10:00Z') });
    expect(
      finalTime('26. 11. 29', { a: ['12:00–14:00'], b: ['11:00–15:00'] }),
    ).toBe('13:30–14:00');
  });
  it('공통 구간이 모두 지났으면 공통 시간 없음', () => {
    jest.useFakeTimers({ now: Date.parse('2026-11-29T04:10:00Z') });
    expect(
      finalTime('26. 11. 29', { a: ['11:00–13:00'], b: ['12:00–13:30'] }),
    ).toBeUndefined();
  });
  it('내일이면 그대로', () => {
    jest.useFakeTimers({ now: Date.parse('2026-11-29T04:10:00Z') });
    expect(
      finalTime('26. 11. 30', { a: ['09:00–10:00'], b: ['09:00–11:00'] }),
    ).toBe('09:00–10:00');
  });
});
