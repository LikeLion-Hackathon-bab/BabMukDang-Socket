/**
 * 리뷰 S1·S4 회귀 시험.
 * S1: 카운트다운·Spring 저장 대기 중 표/준비 변경을 받지 않아 판정·확정·저장이 같은 표를 본다.
 * S4: 준비했던 사람이 재접속하면 남은 사람에게도 줄어든 준비 수가 간다.
 */
import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'socket.io';
import { READY_COUNTDOWN_MS, RoomStoreService } from '../services/room.service';
import { RESULT_TIMEOUT_MS, ServerService } from '../services/server.service';
import { RoomHandlers } from '../gateway/room.gateway';
import { RestaurantService } from 'src/domain/restaurant/services/restaurant.service';
import {
  FakeSpring,
  QA_ENV,
  allReadyAndAdvance,
  bootApp,
  connectUser,
  connected,
  seedAnnouncement,
  sleep,
  type QaClient,
} from './harness';

jest.setTimeout(40_000);
const quiet = {
  log: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};
type Cand = { id: string; label: string };

describe('room lock (S1, S4)', () => {
  const users = ['11', '12', '13'];
  let app: INestApplication | undefined;
  let clients: QaClient[] = [];
  afterEach(async () => {
    clients.forEach((c) => c.close());
    clients = [];
    if (app) await app.close();
    app = undefined;
  });

  it('S1: 카운트다운 중 투표는 거부되어 동점 판정과 확정값이 같은 표를 본다', async () => {
    const booted = await bootApp(0);
    app = booted.app;
    const roomId = `${Date.now() % 100000}7`;
    await seedAnnouncement(booted.port, roomId, users);
    clients = users.map((u) => connectUser(booted.port, u, roomId));
    await Promise.all(clients.map((c) => connected(c)));
    await allReadyAndAdvance(clients, 'location');
    clients.slice(0, 2).forEach((c, i) =>
      c.socket.emit('add-location-candidate', {
        ref: { placeId: String(100 + i), query: `cand-${c.userId}` },
      }),
    );
    await sleep(500);
    const lists = clients[0].of('location-candidate-added') as Cand[][];
    const byName = Object.fromEntries(
      lists[lists.length - 1].map((x) => [x.label, x.id]),
    );
    await allReadyAndAdvance(clients, 'location-vote');
    const [u1, u2, u3] = clients;
    u1.socket.emit('vote-location', { candidateId: byName['cand-11'] });
    u2.socket.emit('vote-location', { candidateId: byName['cand-12'] });
    await sleep(300);
    const readySince = Date.now();
    clients.forEach((c) => c.socket.emit('ready-state', { isReady: true }));
    // 정해진 시간만큼 기다리지 않고, 서버가 3명 준비(카운트다운 시작)를 알린 직후에 표를 보낸다.
    // 전에는 0.5초를 기다렸는데 시험 카운트다운도 0.5초(#259)라, 느린 CI 에서는 카운트다운이 먼저 끝나
    // 표가 동점 재투표 라운드에 정상으로 들어갔다
    await u3.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 3,
      6000,
      readySince,
    );
    const since = Date.now();
    u3.socket.emit('vote-location', { candidateId: byName['cand-12'] });
    // 표가 카운트다운 중에 도착해 'locked' 로 거부됐는지 먼저 확인한다.
    // 카운트다운이 끝난 뒤 도착했다면 여기서 실패해 원인이 바로 보인다
    await u3.waitFor<{ reason: string }>(
      'action-rejected',
      (p) => p.reason === 'locked',
      6000,
      since,
    );
    const st = await u1.waitFor<{ stage: string; reason?: string }>(
      'stage-changed',
      (p) => p.stage !== 'location-vote' || !!p.reason,
      6000,
      since,
    );
    // 늦은 표는 반영되지 않았으므로 1:1 동점으로 재투표
    expect(st).toMatchObject({ stage: 'location-vote', reason: 'tie' });
    const updates = u1.events.filter(
      (e) => e.ev === 'location-vote-updated' && e.at >= since,
    );
    expect(updates).toHaveLength(0);
  });

  it('S1: Spring 저장 대기 중 준비 해제·선택 변경·재준비는 거부되고 확정값은 보낸 값으로 고정된다', async () => {
    const spring = new FakeSpring();
    process.env.SPRING_API_SERVER = (await spring.start()) + '/api/v1';
    process.env.ROOM_RESULT_KEY = QA_ENV.ROOM_RESULT_KEY;
    try {
      const ss = new ServerService(new HttpService(axios.create() as never));
      const store = new RoomStoreService(quiet as never);
      const ROOM = 'announcement:77';
      store.seedFromAnnouncement(ROOM, {
        announcementId: '77',
        location: 'x',
        meetingAt: '2026-12-01T12:00',
        participants: users.map((u) => ({
          userId: u,
          userName: u,
          userProfileImageURL: '',
        })),
        recentMenu: [],
      } as never);
      const rs = new RestaurantService(store);
      store.setStage(ROOM, 'restaurant');
      const room = store.getRoom(ROOM)!;
      room.restaurant = {
        candidateIds: ['A', 'B'],
        // 사람들이 적은 이름. 확정 식당의 대체 글자가 된다(#176)
        names: { A: 'A집', B: 'B집' },
        restaurantUserList: new Map(),
      };
      users.forEach((u) => rs.pickRestaurant(ROOM, u, 'A'));
      const emitted: Array<{ ev: string; p: unknown }> = [];
      const server = {
        to: () => ({
          emit: (ev: string, p: unknown) => emitted.push({ ev, p }),
        }),
      } as unknown as Server;
      new RoomHandlers(
        quiet as never,
        store,
        ss,
      ).handleAutoProgressAnnouncement(server);
      // 시간 제한(운영 5초) 안에 끝나는 느린 저장
      spring.delayMs = RESULT_TIMEOUT_MS - 500;
      users.forEach((u) => store.updateParticipantReadyState(ROOM, u, true));
      await sleep(READY_COUNTDOWN_MS + 300);
      expect(store.isLocked(ROOM)).toBe(true);
      expect(store.updateParticipantReadyState(ROOM, '11', false)).toBe(false);
      rs.pickRestaurant(ROOM, '11', 'B');
      rs.pickRestaurant(ROOM, '12', 'B');
      // 누군가 확정값을 다시 계산해도 저장 뒤에는 보낸 값으로 돌아온다
      store
        .getEventEmitter()
        .emit('request-final-state', { roomId: ROOM, stage: 'restaurant' });
      await sleep(RESULT_TIMEOUT_MS);
      expect(spring.calls.map((c) => c.restaurant)).toEqual(['A집']);
      expect(store.getStage(ROOM)).toBe('finish');
      expect(store.getFinalState(ROOM)?.restaurant?.label).toBe('A집');
    } finally {
      await spring.stop();
    }
  });

  it('S4: 준비했던 사람이 재접속하면 남은 사람에게 줄어든 준비 수가 간다', async () => {
    const booted = await bootApp(0);
    app = booted.app;
    const roomId = `${Date.now() % 100000}8`;
    await seedAnnouncement(booted.port, roomId, users);
    clients = users.map((u) => connectUser(booted.port, u, roomId));
    await Promise.all(clients.map((c) => connected(c)));
    await allReadyAndAdvance(clients, 'location');
    clients[0].socket.emit('ready-state', { isReady: true });
    clients[1].socket.emit('ready-state', { isReady: true });
    await sleep(300);
    const since = Date.now();
    clients[0].socket.disconnect();
    await sleep(100);
    clients[0].socket.connect();
    await connected(clients[0]);
    await sleep(500);
    const counts = (c: QaClient) =>
      c.events
        .filter((e) => e.ev === 'ready-state-changed' && e.at >= since)
        .map((e) => (e.args[0] as { readyCount: number }).readyCount);
    expect(counts(clients[1])).toContain(1);
    expect(counts(clients[2])).toContain(1);
  });
});
