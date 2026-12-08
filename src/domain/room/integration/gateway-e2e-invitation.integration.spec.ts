/**
 * 게이트웨이 E2E: 실제 AppModule + socket.io-client 3명으로 방을 처음부터 끝까지 진행한다.
 * 외부 의존(Spring, 메뉴 추천 AI, 카카오 로컬)은 가짜 HTTP 서버로 대신한다(gateway-e2e.fixture.ts).
 *
 *  (g4) 초대: 날짜 → 시간 → 장소 → … → 식당 → KST 오프셋 시각으로 Spring 저장 → finish
 *  (g5) 초대: 공통 날짜 없음 → 날짜 단계 유지·안내, 고친 뒤 진행
 *  (g6) D1 회귀: 떨어진 두 시간대를 고른 사람이 안 되는 시간은 확정되지 않는다(공통 없음 → 날짜부터 다시)
 *  (g7) D2 회귀: 카카오 검색이 실패해도 식당 단계 초기 상태(빈 목록)와 안내가 온다
 *  (g9) F62: 확정 날짜가 오늘이면 이미 지난 시각은 거절하고 보낸 사람에게만 알린다
 */
import { allReadyAndAdvance, QA_ENV, seedAnnouncement, sleep } from './harness';
import {
  type Final,
  type Menu,
  type StageChanged,
  addPlacesAndGoVote,
  allReadyExpectRetry,
  emitTogether,
  kstDayAfter,
  newRoomId,
  seedInvitation,
  waitInitial,
  D2,
  D3,
  D4,
  D5,
  useGatewayRoom,
} from './gateway-e2e.fixture';

jest.setTimeout(120_000);

describe('게이트웨이 E2E 초대 방 (socket.io-client 3명)', () => {
  const room = useGatewayRoom();

  it('(g4) 초대 전체 흐름: 날짜·시간 교집합 → 장소 → 메뉴 → 식당 → KST 시각으로 저장 후 finish', async () => {
    const invitationId = '3'; // FakeSpring.acceptedInvitations
    room.spring.invitationStored.delete(invitationId);
    expect(await seedInvitation(room.port, invitationId, room.users)).toBe(201);
    await room.join(invitationId, 'invitation');
    const [a, b, c] = room.clients;
    await allReadyAndAdvance(room.clients, 'date');

    a.socket.emit('pick-dates', { dates: [D3, D4] });
    b.socket.emit('pick-dates', { dates: [D4, D5] });
    c.socket.emit('pick-dates', { dates: [D2, D4] });
    await a.waitFor<unknown>(
      'date-updated',
      (p) => JSON.stringify(p).split(D4).length - 1 >= 3,
    );
    await allReadyAndAdvance(room.clients, 'time');

    // F59: 12–14 와 13–15 의 교집합 → 13:00–14:00
    a.socket.emit('pick-times', { times: ['12:00–14:00'] });
    b.socket.emit('pick-times', { times: ['13:00–15:00'] });
    c.socket.emit('pick-times', { times: ['11:00–16:00'] });
    await a.waitFor<unknown>('time-updated', (p) =>
      JSON.stringify(p).includes('11:00–16:00'),
    );
    let since = Date.now();
    await allReadyAndAdvance(room.clients, 'location');
    const afterTime = await b.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.time === '13:00–14:00',
      9000,
      since,
    );
    expect(afterTime.finalState.date).toBe(D4);

    const cands = await addPlacesAndGoVote(room.clients);
    emitTogether(room.clients, 'vote-location', () => ({
      candidateId: cands[2].id,
    }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[cands[2].id] ?? []).length === 3,
    );
    await allReadyAndAdvance(room.clients, 'exclude-menu');
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'menu');
    const labels = (
      await waitInitial<{ availableMenus: Menu[] }>(a, 'menu', since)
    ).initialState!.availableMenus.map((m) => m.label);
    emitTogether(room.clients, 'pick-menu', () => ({ menuId: labels[1] }));
    await a.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === labels[1])?.selectedUsers.length ?? 0) ===
        3,
    );
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'restaurant');
    await waitInitial(a, 'restaurant', since);
    emitTogether(room.clients, 'pick-restaurant', () => ({
      restaurantId: 'r3',
    }));
    await c.waitFor<unknown[]>(
      'restaurant-pick-updated',
      (l) => Array.isArray(l) && l.length === 3,
    );
    await allReadyAndAdvance(room.clients, 'finish');

    const calls = room.spring.invitationCalls.filter(
      (x) => x.id === invitationId,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({
      meetingAt: `${D4}T13:00:00+09:00`,
      // 대체 글자만 보낸다. 지도에서 찍은 곳·이름을 안 적은 식당(#176)
      location: '지도에서 고른 위치',
      restaurant: `${labels[1]} 식당`,
      locationRef: cands[2].ref,
      restaurantRef: {
        placeId: 'r3',
        placeUrl: 'https://place.map.kakao.com/r3',
        query: labels[1],
        group: 'FD6',
        near: cands[2].ref,
      },
    });
  });

  it('(g5) 초대: 공통 날짜가 없으면 날짜 단계에 남아 안내하고, 고친 뒤 진행한다', async () => {
    const invitationId = '3';
    // 앞 시험의 방이 finish 로 끝났다. 새로 시드하면 새 방이다(finish 에서 모두 준비하지 않았으면 지운다)
    await fetch(
      `http://127.0.0.1:${room.port}/api/invitation/${invitationId}/leave`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({ userId: room.users[0], dissolve: true }),
      },
    );
    expect(await seedInvitation(room.port, invitationId, room.users)).toBe(201);
    await room.join(invitationId, 'invitation');
    const [a, b, c] = room.clients;
    await allReadyAndAdvance(room.clients, 'date');
    a.socket.emit('pick-dates', { dates: [D3] });
    b.socket.emit('pick-dates', { dates: [D4] });
    c.socket.emit('pick-dates', { dates: [D3, D4] });
    await sleep(200);
    const retry = await allReadyExpectRetry(
      room.clients,
      'date',
      'no-common-date',
    );
    expect(retry[0].message).toContain('날짜');
    b.socket.emit('pick-dates', { dates: [D3, D4] });
    await sleep(200);
    const since = Date.now();
    await allReadyAndAdvance(room.clients, 'time');
    const fin = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.date === D3,
      9000,
      since,
    );
    expect(fin.finalState.date).toBe(D3);
  });

  it('(g6) D1 회귀: 12–13·17–18 을 고른 사람과 15–16 을 고른 사람의 공통 시간은 없어야 한다', async () => {
    const invitationId = '3';
    await fetch(
      `http://127.0.0.1:${room.port}/api/invitation/${invitationId}/leave`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({ userId: room.users[0], dissolve: true }),
      },
    );
    expect(await seedInvitation(room.port, invitationId, room.users)).toBe(201);
    await room.join(invitationId, 'invitation');
    const [a, b, c] = room.clients;
    await allReadyAndAdvance(room.clients, 'date');
    emitTogether(room.clients, 'pick-dates', () => ({ dates: [D3] }));
    await sleep(200);
    await allReadyAndAdvance(room.clients, 'time');
    a.socket.emit('pick-times', { times: ['12:00–13:00', '17:00–18:00'] });
    b.socket.emit('pick-times', { times: ['15:00–16:00'] });
    c.socket.emit('pick-times', { times: ['09:00–21:00'] });
    await sleep(200);
    // 기대: a 는 15–16 에 안 되므로 공통 시간 없음 → 날짜 단계로(F60)
    const since = Date.now();
    emitTogether(room.clients, 'ready-state', () => ({ isReady: true }));
    const next = await a.waitFor<StageChanged>(
      'stage-changed',
      () => true,
      9000,
      since,
    );
    expect({ stage: next.stage, reason: next.reason }).toEqual({
      stage: 'date',
      reason: 'no-common-time',
    });
  });

  it('(g7) D2 회귀: 식당 검색이 실패해도 식당 단계 초기 상태(빈 목록이라도)가 와야 한다', async () => {
    const roomId = newRoomId();
    expect(await seedAnnouncement(room.port, roomId, room.users)).toBe(201);
    await room.join(roomId);
    await allReadyAndAdvance(room.clients, 'location');
    const cands = await addPlacesAndGoVote(room.clients);
    emitTogether(room.clients, 'vote-location', () => ({
      candidateId: cands[0].id,
    }));
    await room.clients[0].waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[cands[0].id] ?? []).length === 3,
    );
    await allReadyAndAdvance(room.clients, 'exclude-menu');
    let since = Date.now();
    await allReadyAndAdvance(room.clients, 'menu');
    const labels = (
      await waitInitial<{ availableMenus: Menu[] }>(
        room.clients[0],
        'menu',
        since,
      )
    ).initialState!.availableMenus.map((m) => m.label);
    emitTogether(room.clients, 'pick-menu', () => ({ menuId: labels[0] }));
    await sleep(200);
    room.upstreams.kakaoFail = true;
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'restaurant');
    // 기대: 빈 목록이라도 초기 상태(또는 오류 안내)가 와서 화면이 멈추지 않는다
    const init = await waitInitial<{ initialRestaurants: unknown[] }>(
      room.clients[0],
      'restaurant',
      since,
    );
    expect(init.initialState!.initialRestaurants).toEqual([]);
    const notice = await room.clients[0].waitFor<{ reason: string }>(
      'action-rejected',
      (p) => p.reason === 'search-failed',
      5000,
      since,
    );
    expect(notice.reason).toBe('search-failed');
  });
  it('(g9) F62: 확정 날짜가 오늘이면 이미 지난 시각은 거절하고 보낸 사람에게만 알린다', async () => {
    const invitationId = '3';
    await fetch(
      `http://127.0.0.1:${room.port}/api/invitation/${invitationId}/leave`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({ userId: room.users[0], dissolve: true }),
      },
    );
    expect(await seedInvitation(room.port, invitationId, room.users)).toBe(201);
    await room.join(invitationId, 'invitation');
    const [a, b] = room.clients;
    await allReadyAndAdvance(room.clients, 'date');
    const today = kstDayAfter(0);
    emitTogether(room.clients, 'pick-dates', () => ({ dates: [today] }));
    await sleep(200);
    await allReadyAndAdvance(room.clients, 'time');
    let since = Date.now();
    // 00:00 칸은 오늘이면 언제 돌려도 이미 지난 칸이다
    a.socket.emit('pick-times', { times: ['00:00–00:30', '23:30–24:00'] });
    const rej = await a.waitFor<{
      reason: string;
      stage: string;
      message: string;
    }>('action-rejected', (p) => p?.reason === 'past-time', 3000, since);
    expect(rej.stage).toBe('time');
    expect(rej.message).toContain('지난 시각');
    // 보낸 사람에게는 지금 집계를 다시 보내 화면을 맞추게 한다. 저장되지 않았으니 a 의 값은 없다
    const resync = await a.waitFor<{ userId: string; times: string[] }[]>(
      'time-updated',
      () => true,
      3000,
      since,
    );
    expect(JSON.stringify(resync)).not.toContain('00:00–00:30');
    await sleep(200);
    expect(
      b.events.filter(
        (e) =>
          e.at >= since &&
          (e.ev === 'time-updated' || e.ev === 'action-rejected'),
      ),
    ).toHaveLength(0);
    // 내일 날짜였다면 같은 값도 받는다(g4·g6 에서 확인). 오늘 남은 칸만 고르면 받는다
    since = Date.now();
    a.socket.emit('pick-times', { times: ['23:30–24:00'] });
    const nowKst = new Date(Date.now() + 9 * 3600_000);
    const lateNight =
      nowKst.getUTCHours() === 23 && nowKst.getUTCMinutes() >= 30;
    if (lateNight) {
      await a.waitFor(
        'action-rejected',
        (p: { reason?: string }) => p?.reason === 'past-time',
        3000,
        since,
      );
    } else {
      const ok = await b.waitFor<unknown>(
        'time-updated',
        (p) => JSON.stringify(p).includes('23:30–24:00'),
        3000,
        since,
      );
      expect(ok).toBeDefined();
    }
  });
});
