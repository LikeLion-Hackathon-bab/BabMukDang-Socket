/**
 * 게이트웨이 E2E: 실제 AppModule + socket.io-client 3명으로 방을 처음부터 끝까지 진행한다.
 * 외부 의존(Spring, 메뉴 추천 AI, 카카오 로컬)은 가짜 HTTP 서버로 대신한다(gateway-e2e.fixture.ts).
 *
 *  (g1) 공고: 대기 → 장소 → 장소 투표(동점 → 재투표) → 메뉴 제외 → 메뉴(동점 → 재투표)
 *       → 식당(동점 → 재투표) → Spring 저장 → finish. 3명이 같은 순간에 투표·준비한다.
 *  (g2) 메뉴 투표 중 한 명이 끊겼다 붙으면 단계·후보·남의 표를 다시 받고, 준비가 풀리며,
 *       돌아와서 투표해 진행할 수 있다.
 *  (g3) 카운트다운(READY_COUNTDOWN_MS) 중 한 명이 준비를 풀면 단계가 넘어가지 않는다.
 *  (g8) 보안 검토: 숫자·긴 값이 든 이벤트는 거부되고 방은 멈추지 않는다.
 */
import {
  allReadyAndAdvance,
  connected,
  QA_ENV,
  seedAnnouncement,
  sleep,
} from './harness';
import { READY_COUNTDOWN_MS } from '../services/room.service';
import {
  type Final,
  type Menu,
  type Restaurant,
  type StageChanged,
  addPlacesAndGoVote,
  allReadyExpectRetry,
  emitTogether,
  newRoomId,
  seedInvitation,
  waitInitial,
  D3,
  useGatewayRoom,
} from './gateway-e2e.fixture';

jest.setTimeout(120_000);

describe('게이트웨이 E2E 공고 방 (socket.io-client 3명)', () => {
  const room = useGatewayRoom();

  it('(g1) 공고 전체 흐름: 동시 투표, 장소·메뉴·식당 동점 재투표, Spring 저장 후 finish', async () => {
    const roomId = newRoomId();
    // 메뉴 제외는 최근 먹은 메뉴에서만 고를 수 있다
    expect(
      await seedAnnouncement(room.port, roomId, room.users, {
        recentMenu: {
          [room.users[0]]: [{ code: '04017001', label: '된장찌개' }],
        },
      }),
    ).toBe(201);
    await room.join(roomId);
    const [a, b, c] = room.clients;

    await allReadyAndAdvance(room.clients, 'location');
    const cands = await addPlacesAndGoVote(room.clients);
    expect(cands).toHaveLength(3);
    expect(new Set(cands.map((x) => x.ref.lat)).size).toBe(3);

    // --- 장소: 1·1·1 동점 → 재투표 안내, 같은 단계, 준비 해제
    emitTogether(room.clients, 'vote-location', (_c, i) => ({
      candidateId: cands[i].id,
    }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) =>
        cands.every((x) => (p.voteState[x.id] ?? []).length === 1) &&
        Object.values(p.voteState).flat().length === 3,
    );
    const tie = await allReadyExpectRetry(room.clients, 'location-vote', 'tie');
    expect(tie[0].message).toContain('동점');
    await c.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 0,
    );

    // 재투표: b·c 가 a 의 장소로 바꾼다(한 사람 한 표, 이전 표는 빠짐)
    const winner = cands[0];
    emitTogether([b, c], 'vote-location', () => ({ candidateId: winner.id }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[winner.id] ?? []).length === 3,
    );
    let since = Date.now();
    await allReadyAndAdvance(room.clients, 'exclude-menu');
    const afterLocation = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.location?.id === winner.id,
      9000,
      since,
    );
    expect(afterLocation.finalState.location!.ref).toEqual(winner.ref);

    // --- 메뉴 제외: a 가 된장찌개를 뺀다 → 투표 후보에서 빠지고 추천 요청에 실린다
    a.socket.emit('exclude-menu', { code: '04017001', label: '된장찌개' });
    await b.waitFor('menu-exclusion-updated');
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'menu');
    const menuInit = await waitInitial<{ availableMenus: Menu[] }>(
      c,
      'menu',
      since,
    );
    const menus = menuInit.initialState!.availableMenus;
    const labels = menus.map((m) => m.label);
    expect(labels).toHaveLength(6);
    expect(labels).not.toContain('된장찌개');
    expect(labels).not.toContain('식별불가');
    expect(new Set(labels).size).toBe(6);
    const recommendBody = room.upstreams.recommendCalls.at(-1)!;
    expect((recommendBody.user_ids as string[]).sort()).toEqual(room.users);
    expect(JSON.stringify(recommendBody.exclude_menus)).toContain('된장찌개');

    // --- 메뉴: 서로 다른 메뉴 하나씩(1·1·1) → 동점
    emitTogether(room.clients, 'pick-menu', (_c, i) => ({ menuId: labels[i] }));
    await b.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) => l.reduce((n, x) => n + x.selectedUsers.length, 0) === 3,
    );
    await allReadyExpectRetry(room.clients, 'menu', 'tie');

    // 재투표: b 는 자기 표를 거두고(토글) a 의 메뉴로, c 도 a 의 메뉴 추가 → 2·0·1… 단독 1위
    const menuWinner = labels[0];
    b.socket.emit('pick-menu', { menuId: labels[1] }); // 취소
    b.socket.emit('pick-menu', { menuId: menuWinner });
    c.socket.emit('pick-menu', { menuId: menuWinner });
    await a.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === menuWinner)?.selectedUsers.length ?? 0) ===
        3,
    );
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'restaurant');
    const finalMenu = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.menu?.label === menuWinner,
      9000,
      since,
    );
    expect(finalMenu.finalState.menu!.label).toBe(menuWinner);

    // --- 식당: 확정 메뉴·장소 좌표로 검색한다
    const restInit = await waitInitial<{ initialRestaurants: Restaurant[] }>(
      b,
      'restaurant',
      since,
    );
    const rests = restInit.initialState!.initialRestaurants;
    expect(rests.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    const q = room.upstreams.kakaoQueries.at(-1)!;
    expect(q.get('query')).toBe(menuWinner);
    expect(Number(q.get('x'))).toBeCloseTo(winner.ref.lng);
    expect(Number(q.get('y'))).toBeCloseTo(winner.ref.lat);

    // 1·1·1 동점이면 Spring 에 저장하지 않는다
    emitTogether(room.clients, 'pick-restaurant', (_c, i) => ({
      restaurantId: rests[i].id,
    }));
    await c.waitFor<unknown[]>(
      'restaurant-pick-updated',
      (l) => Array.isArray(l) && l.length === 3,
    );
    const callsBefore = room.spring.calls.length;
    await allReadyExpectRetry(room.clients, 'restaurant', 'tie');
    expect(room.spring.calls.length).toBe(callsBefore);

    // 재투표: c 가 b 의 식당으로 → r2 단독 1위(2표)
    c.socket.emit('pick-restaurant', { restaurantId: 'r2' });
    await a.waitFor<Array<{ userId: string; restaurantId: string }>>(
      'restaurant-pick-updated',
      (l) =>
        l.find((x) => x.userId === '23')?.restaurantId === 'r2' &&
        l.filter((x) => x.restaurantId === 'r2').length === 2,
    );
    // 친구들에게 보일 이름은 사람이 직접 적는다(#176)
    a.socket.emit('name-restaurant', {
      restaurantId: 'r2',
      name: '합정 돈가스',
    });
    await b.waitFor('restaurant-names-updated');
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'finish');
    const done = await c.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.restaurant?.id === 'r2',
      9000,
      since - 5000,
    );
    expect(done.finalState.restaurant!.label).toBe('합정 돈가스');
    expect(JSON.stringify(done.finalState)).not.toContain('126.92');
    const saved = room.spring.calls.filter((x) => x.id === roomId);
    expect(saved).toHaveLength(1);
    expect(saved[0].restaurant).toBe('합정 돈가스');
    // finish 전이는 각자 정확히 한 번
    for (const cl of room.clients)
      expect(
        cl
          .of('stage-changed')
          .filter((p) => (p as StageChanged).stage === 'finish'),
      ).toHaveLength(1);

    // finish 에서 모두 준비 → meeting-saved
    since = Date.now();
    emitTogether(room.clients, 'ready-state', () => ({ isReady: true }));
    await Promise.all(
      room.clients.map((cl) =>
        cl.waitFor('meeting-saved', undefined, 9000, since),
      ),
    );
  });

  it('(g2) 메뉴 투표 중 재접속: 단계·후보·남의 표를 다시 받고 준비가 풀리며, 이어서 진행된다', async () => {
    const roomId = newRoomId();
    expect(await seedAnnouncement(room.port, roomId, room.users)).toBe(201);
    await room.join(roomId);
    const [a, b, c] = room.clients;
    await allReadyAndAdvance(room.clients, 'location');
    const cands = await addPlacesAndGoVote(room.clients);
    emitTogether(room.clients, 'vote-location', () => ({
      candidateId: cands[1].id,
    }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[cands[1].id] ?? []).length === 3,
    );
    await allReadyAndAdvance(room.clients, 'exclude-menu');
    let since = Date.now();
    await allReadyAndAdvance(room.clients, 'menu');
    const labels = (
      await waitInitial<{ availableMenus: Menu[] }>(a, 'menu', since)
    ).initialState!.availableMenus.map((m) => m.label);

    // c 가 먼저 준비한 상태에서 끊긴다
    since = Date.now();
    c.socket.emit('ready-state', { isReady: true });
    await a.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 1,
      5000,
      since,
    );
    c.socket.disconnect();
    await a.waitFor('leave-room', undefined, 5000, Date.now() - 50);

    // 끊긴 동안 a·b 가 투표
    emitTogether([a, b], 'pick-menu', () => ({ menuId: labels[2] }));
    await a.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === labels[2])?.selectedUsers.length ?? 0) ===
        2,
    );

    // 다시 붙기
    since = Date.now();
    c.socket.connect();
    await connected(c);
    const stage = await c.waitFor<StageChanged>(
      'stage-changed',
      () => true,
      5000,
      since,
    );
    expect(stage.stage).toBe('menu');
    const re = await waitInitial<{
      availableMenus: Menu[];
      menuPerUserSelections: Array<{ menuId: string; selectedUsers: string[] }>;
    }>(c, 'menu', since);
    expect(re.initialState!.availableMenus.map((m) => m.label)).toEqual(labels);
    const sel = re.initialState!.menuPerUserSelections.find(
      (x) => x.menuId === labels[2],
    );
    expect(sel?.selectedUsers.sort()).toEqual(['21', '22']);
    // 준비했던 c 가 재접속하면 남은 사람에게 준비 0 이 간다(S4)
    await a.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 0,
      5000,
      since,
    );

    // 돌아와서 투표하고 진행
    c.socket.emit('pick-menu', { menuId: labels[2] });
    await b.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === labels[2])?.selectedUsers.length ?? 0) ===
        3,
    );
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'restaurant');
    const fin = await c.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.menu?.label === labels[2],
      9000,
      since,
    );
    expect(fin.finalState.menu!.label).toBe(labels[2]);
  });

  it('(g3) 카운트다운 중 한 명이 준비를 풀면 단계가 넘어가지 않고, 다시 모두 준비하면 넘어간다', async () => {
    const roomId = newRoomId();
    expect(await seedAnnouncement(room.port, roomId, room.users)).toBe(201);
    await room.join(roomId);
    const [a, b] = room.clients;
    const since = Date.now();
    emitTogether(room.clients, 'ready-state', () => ({ isReady: true }));
    await a.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 3,
    );
    // 카운트다운 중간에 준비를 푼다. 카운트다운 길이는 시험 설정(test/jest-setup.ts)을 따른다
    await sleep(Math.floor(READY_COUNTDOWN_MS * 0.4));
    b.socket.emit('ready-state', { isReady: false });
    await sleep(READY_COUNTDOWN_MS + 1500);
    for (const cl of room.clients)
      expect(
        cl.events.filter(
          (e) =>
            e.ev === 'stage-changed' &&
            e.at >= since &&
            (e.args[0] as StageChanged).stage === 'location',
        ),
      ).toHaveLength(0);
    await allReadyAndAdvance(room.clients, 'location');
  });

  it('(g8) 보안 검토: 숫자·긴 값이 든 이벤트는 거부되고 방은 멈추지 않는다', async () => {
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
    const rejected = (since: number) =>
      a.waitFor<{ reason: string }>(
        'action-rejected',
        (p) => p?.reason === 'invalid',
        3000,
        since,
      );
    let since = Date.now();
    a.socket.emit('chat-message', { text: 'x'.repeat(501) });
    await rejected(since);
    await sleep(200);
    expect(b.of('chat-message')).toHaveLength(0);
    await allReadyAndAdvance(room.clients, 'date');
    since = Date.now();
    a.socket.emit('pick-dates', { dates: [1, 2] });
    await rejected(since);
    emitTogether(room.clients, 'pick-dates', () => ({ dates: [D3] }));
    await sleep(200);
    await allReadyAndAdvance(room.clients, 'time');
    since = Date.now();
    // 전에는 이 값이 저장돼 모두 준비할 때 확정 계산이 예외로 멈췄다
    a.socket.emit('pick-times', { times: [1] });
    await rejected(since);
    emitTogether(room.clients, 'pick-times', () => ({
      times: ['12:00–13:00'],
    }));
    await sleep(200);
    since = Date.now();
    await allReadyAndAdvance(room.clients, 'location');
    const fin = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => !!p?.finalState?.time,
      9000,
      since,
    );
    expect(fin.finalState.time).toBeDefined();
  });
});
