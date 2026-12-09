/**
 * 완료(식당 확정 → finish) 전이를 실제 RoomStoreService·RoomHandlers·ServerService 와
 * 가짜 Spring HTTP 서버로 재현한다.
 *  (c) 같은 완료가 두 번 오면 Spring 저장이 두 번 호출되는가
 *  (d) Spring 응답 실패·지연 시 단계 전이
 */
import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import type { Server } from 'socket.io';
import { READY_COUNTDOWN_MS, RoomStoreService } from '../services/room.service';
import { RESULT_TIMEOUT_MS, ServerService } from '../services/server.service';
import { RoomHandlers } from '../gateway/room.gateway';
import { FakeSpring, QA_ENV, sleep } from './harness';

jest.setTimeout(30_000);

const ROOM = 'announcement:77';
const USERS = ['11', '12', '13'];
const quietLogger = {
  log: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};

async function setup() {
  const spring = new FakeSpring();
  process.env.SPRING_API_SERVER = (await spring.start()) + '/api/v1';
  process.env.ROOM_RESULT_KEY = QA_ENV.ROOM_RESULT_KEY;
  const serverService = new ServerService(
    new HttpService(axios.create() as never),
  );
  const store = new RoomStoreService(quietLogger as never, serverService);
  store.seedFromAnnouncement(ROOM, {
    announcementId: '77',
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: USERS.map((u) => ({
      userId: u,
      userName: u,
      userProfileImageURL: '',
    })) as never,
    recentMenu: [] as never,
  });
  store.setStage(ROOM, 'restaurant');
  store.getFinalState(ROOM)!.restaurant = { id: '', label: '초밥집' };
  const emitted: Array<{ ev: string; at: number; payload: unknown }> = [];
  const server = {
    to: () => ({
      emit: (ev: string, payload: unknown) =>
        emitted.push({ ev, payload, at: Date.now() }),
    }),
  } as unknown as Server;
  const handlers = new RoomHandlers(quietLogger as never, store, serverService);
  handlers.handleAutoProgressAnnouncement(server);
  const readyAll = () =>
    USERS.forEach((u) => store.updateParticipantReadyState(ROOM, u, true));
  const count = (ev: string) => emitted.filter((e) => e.ev === ev).length;
  const stageChanges = () =>
    emitted
      .filter((e) => e.ev === 'stage-changed')
      .map((e) => (e.payload as { stage: string }).stage);
  return { spring, store, emitted, readyAll, count, stageChanges };
}

describe('완료 전이와 Spring 저장', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    const t = ctx?.store.getRoom(ROOM)?.timeout;
    if (t) clearTimeout(t);
    await ctx?.spring.stop();
  });

  it('(c1) 완료 이벤트가 두 번 겹쳐 와도 Spring 저장·finish 전이는 한 번', async () => {
    ctx = await setup();
    ctx.spring.delayMs = 300;
    const emitter = ctx.store.getEventEmitter();
    emitter.emit('ready-state-completed', {
      roomId: ROOM,
      stage: 'restaurant',
    });
    emitter.emit('ready-state-completed', {
      roomId: ROOM,
      stage: 'restaurant',
    });
    await sleep(800);
    // 늦게 재전달된 같은 완료(이미 finish)
    emitter.emit('ready-state-completed', {
      roomId: ROOM,
      stage: 'restaurant',
    });
    await sleep(500);
    expect(ctx.spring.calls).toHaveLength(1);
    expect(ctx.spring.stored.get('77')).toBe('초밥집');
    expect(ctx.stageChanges()).toEqual(['finish']);
    expect(ctx.store.getStage(ROOM)).toBe('finish');
  });

  it('(c2) Spring 저장이 느린 동안 준비를 다시 눌러도 저장은 한 번', async () => {
    ctx = await setup();
    // 시간 제한보다 조금 짧게 늦는 저장(운영 5초 중 4초에 해당)
    ctx.spring.delayMs = RESULT_TIMEOUT_MS - 500;
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 300); // 카운트다운 → 저장 요청 시작
    expect(ctx.spring.calls).toHaveLength(1);
    // 재연결·연타로 같은 사용자가 준비를 다시 보냄
    ctx.store.updateParticipantReadyState(ROOM, '11', true);
    await sleep(RESULT_TIMEOUT_MS);
    expect(ctx.spring.calls).toHaveLength(1);
    expect(ctx.stageChanges()).toEqual(['finish']);
    expect(ctx.count('meeting-save-failed')).toBe(0);
  });

  it('(d1) Spring 이 실패하면 식당 단계에 남고, 다시 준비하면 저장 후 finish', async () => {
    ctx = await setup();
    ctx.spring.failNext = 1;
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 1500);
    expect(ctx.count('meeting-save-failed')).toBe(1);
    expect(ctx.store.getStage(ROOM)).toBe('restaurant');
    expect(ctx.store.getRoom(ROOM)).toBeDefined();
    expect(ctx.store.getParticipantReadyCount(ROOM)).toBe(0);
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 1500);
    expect(ctx.spring.calls).toHaveLength(2);
    expect(ctx.stageChanges()).toEqual(['finish']);
  });

  it('(d2) Spring 이 시간 제한(운영 5초)보다 늦으면(커밋은 됨) 실패 안내 → 같은 식당으로 재시도하면 finish', async () => {
    ctx = await setup();
    ctx.spring.delayMs = RESULT_TIMEOUT_MS + 600;
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + RESULT_TIMEOUT_MS + 400);
    expect(ctx.count('meeting-save-failed')).toBe(1);
    expect(ctx.store.getStage(ROOM)).toBe('restaurant');
    await sleep(400); // Spring 은 늦게나마 커밋
    expect(ctx.spring.stored.get('77')).toBe('초밥집');
    ctx.spring.delayMs = 0;
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 1500);
    expect(ctx.stageChanges()).toEqual(['finish']);
  });
});

describe('공고 409 저장값 채택 (contracts/meeting-result.md)', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    const t = ctx?.store.getRoom(ROOM)?.timeout;
    if (t) clearTimeout(t);
    await ctx?.spring.stop();
  });

  it('(d3) 시간 초과 뒤 Spring 이 늦게 커밋했고 사람들이 식당을 바꿔 다시 준비 → 409 저장값으로 finish', async () => {
    ctx = await setup();
    ctx.spring.stored.set('77', '초밥집'); // 앞 요청이 늦게 커밋됨
    ctx.store.getFinalState(ROOM)!.restaurant = {
      id: '',
      label: '돈까스집',
    };
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 1500);
    expect(ctx.spring.calls.map((c) => c.restaurant)).toEqual(['돈까스집']);
    expect(ctx.count('meeting-save-failed')).toBe(0);
    expect(ctx.stageChanges()).toEqual(['finish']);
    expect(ctx.store.getFinalState(ROOM)!.restaurant!.label).toBe('초밥집');
    expect(ctx.count('final-state-response')).toBe(1);
  });

  it('(R2-1) 저장 대기 중 해산·재시드되면 옛 409 채택값을 새 방에 방송하지 않는다', async () => {
    ctx = await setup();
    ctx.spring.stored.set('77', '초밥집'); // 다른 값이 이미 저장됨 → 409 data
    ctx.store.getFinalState(ROOM)!.restaurant = { id: '', label: '돈까스집' };
    ctx.spring.delayMs = 800;
    ctx.store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: ROOM, stage: 'restaurant' });
    await sleep(200);
    ctx.store.leaveRoom(ROOM, '13', true); // 해산
    ctx.store.seedFromAnnouncement(ROOM, {
      announcementId: '77',
      location: '마포',
      meetingAt: '2026-12-01T12:00',
      participants: USERS.map((u) => ({
        userId: u,
        userName: u,
        userProfileImageURL: '',
      })) as never,
      recentMenu: [] as never,
    });
    const since = Date.now();
    await sleep(1200);
    const after = ctx.emitted.filter(
      (e) =>
        e.at >= since &&
        [
          'final-state-response',
          'stage-changed',
          'meeting-save-failed',
        ].includes(e.ev),
    );
    expect(after).toEqual([]);
    expect(ctx.store.getStage(ROOM)).toBe('waiting');
    expect(ctx.store.getFinalState(ROOM)!.restaurant).toBeUndefined();
    expect(ctx.store.isTransitioning(ROOM)).toBe(false);
  });

  it('(S6) 409 저장값이 다르면 그 글자로 확정한다. 장소 참조가 없던 저장값이면 id 를 비운다(#176)', async () => {
    ctx = await setup();
    ctx.spring.stored.set('77', '초밥 식당');
    const room = ctx.store.getRoom(ROOM)!;
    room.restaurant = {
      candidateIds: ['D', 'S'],
      restaurantUserList: new Map(),
    };
    ctx.store.getFinalState(ROOM)!.restaurant = {
      id: 'D',
      label: '돈까스 식당',
      ref: { placeId: 'D', query: '돈까스' },
    };
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 1500);
    expect(ctx.stageChanges()).toEqual(['finish']);
    expect(ctx.store.getFinalState(ROOM)!.restaurant).toEqual({
      id: '',
      label: '초밥 식당',
    });
  });
});

const INV = 'invitation:3';
async function setupInvitation(
  room = INV,
  people = ['1', '2'],
): Promise<ReturnType<typeof makeInvitationRoom>> {
  return makeInvitationRoom(room, people);
}
async function makeInvitationRoom(INV: string, people: string[]) {
  const spring = new FakeSpring();
  process.env.SPRING_API_SERVER = (await spring.start()) + '/api/v1';
  process.env.ROOM_RESULT_KEY = QA_ENV.ROOM_RESULT_KEY;
  const serverService = new ServerService(
    new HttpService(axios.create() as never),
  );
  const store = new RoomStoreService(quietLogger as never, serverService);
  store.seedFromInvitation(INV, {
    invitationId: INV.slice('invitation:'.length),
    participants: people.map((u) => ({
      userId: u,
      username: '회원' + u,
      userProfileImageURL: '',
    })),
    recentMenu: [],
  } as never);
  store.setStage(INV, 'restaurant');
  Object.assign(store.getFinalState(INV)!, {
    date: '26. 12. 01',
    time: '13:00–14:00',
    location: {
      id: 'c',
      label: '강남역 2번 출구',
      ref: { placeId: '8', query: '강남역 2번 출구' },
    },
    restaurant: { id: '9', label: '확정 초밥집' },
  });
  const emitted: Array<{ ev: string; payload: unknown }> = [];
  const server = {
    to: () => ({
      emit: (ev: string, payload: unknown) => emitted.push({ ev, payload }),
    }),
  } as unknown as Server;
  new RoomHandlers(
    quietLogger as never,
    store,
    serverService,
  ).handleAutoProgressInvitation(server);
  const readyAll = () =>
    people.forEach((u) => store.updateParticipantReadyState(INV, u, true));
  const count = (ev: string) => emitted.filter((e) => e.ev === ev).length;
  const stages = () =>
    emitted
      .filter((e) => e.ev === 'stage-changed')
      .map((e) => (e.payload as { stage: string }).stage);
  return { spring, store, readyAll, count, stages, emitted };
}

describe('초대방 결과 저장 (contracts/invitation-result.md)', () => {
  let ctx: Awaited<ReturnType<typeof setupInvitation>>;
  afterEach(async () => {
    const t = ctx?.store.getRoom(INV)?.timeout;
    if (t) clearTimeout(t);
    await ctx?.spring.stop();
  });

  it('(i1) 식당 → finish 전에 KST 오프셋 시각으로 저장하고, 겹친 완료는 한 번만', async () => {
    ctx = await setupInvitation();
    ctx.spring.delayMs = 300;
    const em = ctx.store.getEventEmitter();
    em.emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    em.emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    await sleep(800);
    em.emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    await sleep(300);
    expect(ctx.spring.invitationCalls).toHaveLength(1);
    expect(ctx.spring.invitationCalls[0].body).toEqual({
      invitationId: 3,
      meetingAt: '2026-12-01T13:00:00+09:00',
      location: '강남역 2번 출구',
      restaurant: '확정 초밥집',
      // 장소 참조만 보낸다(#176). 확정 식당에 참조가 없으면 빠진다
      locationRef: { placeId: '8', query: '강남역 2번 출구' },
    });
    expect(ctx.stages()).toEqual(['finish']);
    // finish 에서 모두 준비 → meeting-saved, 방 삭제
    em.emit('ready-state-completed', { roomId: INV, stage: 'finish' });
    await sleep(50);
    expect(ctx.count('meeting-saved')).toBe(1);
    expect(ctx.store.getRoom(INV)).toBeUndefined();
  });

  it('(i2) Spring 실패 → 식당 단계 유지·실패 안내, 다시 준비하면 저장 후 finish', async () => {
    ctx = await setupInvitation();
    ctx.spring.failNext = 1;
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 1500);
    expect(ctx.count('meeting-save-failed')).toBe(1);
    expect(ctx.store.getStage(INV)).toBe('restaurant');
    expect(ctx.store.getParticipantReadyCount(INV)).toBe(0);
    ctx.readyAll();
    await sleep(READY_COUNTDOWN_MS + 1500);
    expect(ctx.spring.invitationCalls).toHaveLength(2);
    expect(ctx.stages()).toEqual(['finish']);
  });

  it('(i3) 409 data(이미 다른 값으로 저장) → 저장값을 채택해 finish', async () => {
    ctx = await setupInvitation();
    ctx.spring.invitationStored.set('3', {
      meetingAt: '2026-12-01T05:00:00Z', // = KST 14:00
      location: '역삼역',
      restaurant: '먼저 커밋된 집',
    });
    ctx.store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    await sleep(500);
    expect(ctx.stages()).toEqual(['finish']);
    const f = ctx.store.getFinalState(INV)!;
    expect(f.restaurant!.label).toBe('먼저 커밋된 집');
    expect(f.location!.label).toBe('역삼역');
    expect([f.date, f.time]).toEqual(['26. 12. 01', '14:00']);
    expect(ctx.count('final-state-response')).toBe(1);
  });

  it('(i4) 409 without data(취소·수락 안 됨) → 확정 아님: 방을 닫는다. 결과 누락은 finish 로 가지 않는다', async () => {
    ctx = await setupInvitation();
    const em = ctx.store.getEventEmitter();
    ctx.store.getFinalState(INV)!.time = '';
    em.emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    await sleep(300);
    expect(ctx.count('meeting-save-failed')).toBe(1); // 결과 누락: Spring 호출 없이 실패 안내
    expect(ctx.spring.invitationCalls).toHaveLength(0);
    ctx.store.getFinalState(INV)!.time = '13:00–14:00';
    ctx.spring.acceptedInvitations.clear();
    const dissolved: unknown[] = [];
    em.on('room-dissolved', (e) => dissolved.push(e));
    em.emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    await sleep(500);
    expect(ctx.spring.invitationCalls).toHaveLength(1);
    expect(dissolved).toEqual([{ roomId: INV, reason: 'closed-by-server' }]);
    expect(ctx.store.getRoom(INV)).toBeUndefined();
    expect(ctx.stages()).toEqual([]);
    expect(ctx.count('meeting-save-failed')).toBe(1);
  });
});

describe('그룹 초대방 결과 저장 (TimeToEat#399)', () => {
  const GROUP = 'invitation:g5';
  let ctx: Awaited<ReturnType<typeof setupInvitation>>;
  afterEach(async () => {
    const t = ctx?.store.getRoom(GROUP)?.timeout;
    if (t) clearTimeout(t);
    await ctx?.spring.stop();
  });

  it('(g1) 세 명 방이 그룹 결과 주소로 한 번 저장하고 finish 로 간다', async () => {
    ctx = await setupInvitation(GROUP, ['1', '2', '3']);
    expect(ctx.store.getRoom(GROUP)?.participants.size).toBe(3);
    const em = ctx.store.getEventEmitter();
    em.emit('ready-state-completed', { roomId: GROUP, stage: 'restaurant' });
    await sleep(300);
    expect(ctx.spring.invitationCalls).toHaveLength(1);
    expect(ctx.spring.invitationCalls[0]).toMatchObject({
      id: 'g5',
      body: {
        groupId: 5,
        meetingAt: '2026-12-01T13:00:00+09:00',
        location: '강남역 2번 출구',
        restaurant: '확정 초밥집',
      },
    });
    expect(ctx.stages()).toEqual(['finish']);
  });
});
