import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import type { Server, Socket } from 'socket.io';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { ServerService } from 'src/domain/room/services/server.service';
import { RoomHandlers } from 'src/domain/room/gateway/room.gateway';
import { MenuService } from 'src/domain/menu/services/menu.service';
import {
  deserializeRoom,
  serializeRoom,
} from 'src/domain/room/persistence/room-snapshot.codec';

/**
 * 단계 마감 타이머·연장·단계 번호(E2E-14-E04·E05, TC-D072, E2E-16-E01)
 * - 마감은 서버 시각으로 정한다. 마감되면 낸 표로 넘어가고 안 낸 사람은 기권한다
 * - 표가 없거나 동점이면 같은 단계를 새 마감으로 다시 한다
 * - 저장 직전 단계(식당)는 마감되면 한 번 유예하고, 유예 뒤 절반 이상 준비했으면 준비한 사람 기준으로 정한다(C-02)
 * - 아무도 없으면 멈추고, 누가 들어오면 다시 건다
 * - 마감 시각이 지난 표, 이전 단계 번호로 보낸 표·준비는 받지 않는다
 */
jest.setTimeout(20000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = {
  log: () => {},
  debug: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};
const serverService = new ServerService(
  new HttpService(axios.create() as never),
);

type Sent = { to: string; ev: string; payload: any };
function setup(timerMs = 300) {
  const store = new RoomStoreService(quiet as never);
  store.stageTimerMs = timerMs;
  store.stageExtendMs = 500;
  store.lastStageGraceMs = 300;
  new MenuService(store);
  const sent: Sent[] = [];
  const server = {
    to: (to: string) => ({
      emit: (ev: string, payload: unknown) => sent.push({ to, ev, payload }),
    }),
  } as unknown as Server;
  const h = new RoomHandlers(quiet as never, store, serverService);
  h.handleFinalStateResponse(server);
  h.handleInitialStateResponse(server);
  h.handleAutoProgressAnnouncement(server);
  return { store, h, sent, server };
}
function seed(store: RoomStoreService, roomId: string, users: string[]) {
  store.seedFromAnnouncement(roomId, {
    announcementId: roomId.split(':')[1],
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: users.map((u) => ({
      userId: u,
      userName: `이름${u}`,
      userProfileImageURL: '',
    })) as never,
    recentMenu: [] as never,
  });
}
function menuBoard(selections: Array<[string, string[]]>) {
  return {
    availableMenus: [
      { code: '01', label: '김치찌개' },
      { code: '02', label: '물냉면' },
    ] as never,
    menuPerUserSelections: new Map(
      selections.map(([k, v]) => [k, new Set(v)] as const),
    ),
    maxMenusPerUser: 3,
    selectionDeadline: undefined,
  };
}
function fakeClient(id = 'sock-1') {
  const sent: Array<{ ev: string; payload: any }> = [];
  const client = {
    id,
    emit: (ev: string, payload: unknown) => sent.push({ ev, payload }),
  } as unknown as Socket;
  return { client, sent };
}
function toMenu(store: RoomStoreService, roomId: string) {
  store.setStage(roomId, 'menu');
  store.startStageClock(roomId);
}

afterEach(() => jest.restoreAllMocks());

describe('단계 마감 타이머', () => {
  it('대기 단계에는 타이머가 없고, 투표 단계는 서버 시각 마감과 단계 번호가 붙는다', () => {
    const { store, h } = setup(180_000);
    const ROOM = 'announcement:701';
    seed(store, ROOM, ['1', '2']);
    store.startStageClock(ROOM);
    expect(store.getStageTimer(ROOM).deadlineAt).toBeNull();
    const before = Date.now();
    toMenu(store, ROOM);
    const t = h.stageClock(ROOM);
    expect(t.stageSeq).toBe(2);
    expect(t.deadlineAt).toBeGreaterThanOrEqual(before + 180_000);
    expect(t.deadlineAt).toBeLessThanOrEqual(Date.now() + 180_000);
    expect(typeof t.serverNow).toBe('number');
    store.deleteRoom(ROOM);
  });

  it('마감되면 낸 표로 다음 단계로 간다(안 낸 사람은 기권)', async () => {
    const { store, sent } = setup();
    const ROOM = 'announcement:702';
    seed(store, ROOM, ['1', '2', '3']);
    store.noteConnected(ROOM);
    toMenu(store, ROOM);
    store.getRoom(ROOM)!.menu = menuBoard([['김치찌개', ['1']]]);
    const seq = store.getStageSeq(ROOM);
    await sleep(500);
    expect(store.getStage(ROOM)).toBe('restaurant');
    expect(store.getFinalState(ROOM)!.menu).toEqual(
      expect.objectContaining({ label: '김치찌개' }),
    );
    const expired = sent.find(
      (s) => s.ev === 'stage-timer' && s.payload.expired,
    );
    expect(expired?.payload.message).toContain('지금까지 고른 것');
    const changed = sent.filter((s) => s.ev === 'stage-changed');
    expect(changed).toHaveLength(1);
    expect(changed[0].payload).toEqual(
      expect.objectContaining({ stage: 'restaurant', stageSeq: seq + 1 }),
    );
    expect(changed[0].payload.deadlineAt).toBeGreaterThan(Date.now());
    store.deleteRoom(ROOM);
  });

  it('마감됐는데 아무도 안 골랐으면 같은 단계를 새 마감으로 다시 한다', async () => {
    const { store, sent } = setup();
    const ROOM = 'announcement:703';
    seed(store, ROOM, ['1', '2']);
    store.noteConnected(ROOM);
    toMenu(store, ROOM);
    store.getRoom(ROOM)!.menu = menuBoard([]);
    const seq = store.getStageSeq(ROOM);
    await sleep(450);
    expect(store.getStage(ROOM)).toBe('menu');
    const changed = sent.filter((s) => s.ev === 'stage-changed');
    expect(changed[0].payload).toEqual(
      expect.objectContaining({
        stage: 'menu',
        reason: 'no-votes',
        stageSeq: seq + 1,
      }),
    );
    expect(store.getStageTimer(ROOM).deadlineAt).toBeGreaterThan(Date.now());
    store.deleteRoom(ROOM);
  });

  it('아무도 연결돼 있지 않으면 넘기지 않고 멈춘다. 누가 들어오면 다시 건다', async () => {
    const { store, h, sent, server } = setup();
    const ROOM = 'announcement:704';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    store.getRoom(ROOM)!.menu = menuBoard([['김치찌개', ['1']]]);
    await sleep(450);
    expect(store.getStage(ROOM)).toBe('menu');
    expect(store.getStageTimer(ROOM).deadlineAt).toBeNull();
    expect(sent.filter((s) => s.ev === 'stage-changed')).toHaveLength(0);
    store.noteConnected(ROOM);
    h.resumeTimerOnConnect(server, ROOM);
    const resumed = sent.find((s) => s.ev === 'stage-timer');
    expect(resumed?.payload.deadlineAt).toBeGreaterThan(Date.now());
    await sleep(450);
    expect(store.getStage(ROOM)).toBe('restaurant');
    store.deleteRoom(ROOM);
  });

  it('저장 직전 단계(식당)는 마감되면 한 번 유예하고, 고른 식당이 없으면 확정하지 않는다', async () => {
    const { store, sent } = setup();
    const save = jest.spyOn(serverService, 'saveConfirmedRestaurant');
    const ROOM = 'announcement:705';
    seed(store, ROOM, ['1', '2']);
    store.noteConnected(ROOM);
    store.setStage(ROOM, 'restaurant');
    store.startStageClock(ROOM);
    await sleep(450);
    const grace = sent.find((s) => s.ev === 'stage-timer' && s.payload.graced);
    expect(grace?.payload.message).toContain(
      '준비한 사람 기준으로 식당을 정해요',
    );
    expect(store.getStageTimer(ROOM).deadlineAt).not.toBeNull();
    await sleep(400);
    expect(save).not.toHaveBeenCalled();
    expect(store.getStage(ROOM)).toBe('restaurant');
    expect(store.getStageTimer(ROOM).deadlineAt).toBeNull();
    const notice = sent.find(
      (s) => s.ev === 'stage-timer' && s.payload.expired,
    );
    expect(notice?.payload.message).toContain('식당을 골라 준비해야');
    store.deleteRoom(ROOM);
  });

  it('유예 뒤 절반 이상 준비했으면 준비한 사람 표로 식당을 정해 저장한다(C-02)', async () => {
    const { store, sent } = setup();
    const save = jest
      .spyOn(serverService, 'saveConfirmedRestaurant')
      .mockResolvedValue(undefined);
    const ROOM = 'announcement:708';
    seed(store, ROOM, ['1', '2']);
    store.noteConnected(ROOM);
    store.setStage(ROOM, 'restaurant');
    const room = store.getRoom(ROOM)!;
    room.final.menu = { code: '01', label: '김치찌개' };
    // 1:1 동점. 준비한 1번이 고른 A 로 정한다(준비 안 한 2번이 모두를 막지 않는다)
    room.restaurant = {
      candidateIds: ['A', 'B'],
      restaurantUserList: new Map([
        ['1', 'A'],
        ['2', 'B'],
      ]),
    };
    store.startStageClock(ROOM);
    store.updateParticipantReadyState(ROOM, '1', true);
    await sleep(900);
    expect(save).toHaveBeenCalledWith(
      '708',
      '김치찌개 식당',
      expect.anything(),
    );
    expect(store.getStage(ROOM)).toBe('finish');
    const changed = sent.find(
      (s) => s.ev === 'stage-changed' && s.payload.stage === 'finish',
    );
    expect(changed?.payload.message).toContain('준비한 사람 기준으로');
    expect(changed?.payload.decidedStage).toBe('restaurant');
    store.deleteRoom(ROOM);
  });

  it('유예 뒤에도 준비한 사람이 절반이 안 되면 정하지 않는다', async () => {
    const { store, sent } = setup();
    const save = jest.spyOn(serverService, 'saveConfirmedRestaurant');
    const ROOM = 'announcement:709';
    seed(store, ROOM, ['1', '2', '3']);
    store.noteConnected(ROOM);
    store.setStage(ROOM, 'restaurant');
    store.getRoom(ROOM)!.restaurant = {
      candidateIds: ['A'],
      restaurantUserList: new Map([['1', 'A']]),
    };
    store.startStageClock(ROOM);
    store.updateParticipantReadyState(ROOM, '1', true);
    await sleep(900);
    expect(save).not.toHaveBeenCalled();
    expect(store.getStage(ROOM)).toBe('restaurant');
    const notice = sent.find(
      (s) => s.ev === 'stage-timer' && s.payload.expired,
    );
    expect(notice?.payload.message).toContain('절반 이상 준비해야');
    store.deleteRoom(ROOM);
  });

  it('넘어가는 중(잠금)에 마감되면 잠금이 풀린 뒤 마감을 처리한다', async () => {
    const { store } = setup();
    const ROOM = 'announcement:706';
    seed(store, ROOM, ['1', '2']);
    store.noteConnected(ROOM);
    toMenu(store, ROOM);
    store.getRoom(ROOM)!.menu = menuBoard([['김치찌개', ['1']]]);
    // 모두 준비해 넘어가는 중이라고 친다(카운트다운이 마감과 겹침)
    store.beginTransition(ROOM);
    await sleep(450);
    expect(store.getStage(ROOM)).toBe('menu');
    // 준비가 풀려 취소됐다. 멈춰 있지 않고 곧 마감을 처리한다
    store.endTransition(ROOM);
    await sleep(1300);
    expect(store.getStage(ROOM)).toBe('restaurant');
    expect(store.isPastDeadline(ROOM)).toBe(false);
    store.deleteRoom(ROOM);
  });

  it('식당 단계에서 마감돼 멈춘 타이머는 다시 들어와도 새로 걸지 않는다', async () => {
    const { store, h, sent, server } = setup();
    const ROOM = 'announcement:707';
    seed(store, ROOM, ['1', '2']);
    store.noteConnected(ROOM);
    store.setStage(ROOM, 'restaurant');
    store.startStageClock(ROOM);
    // 마감 → 유예 → 유예 끝
    await sleep(850);
    const notices = () =>
      sent.filter((s) => s.ev === 'stage-timer' && s.payload.expired).length;
    expect(notices()).toBe(1);
    h.resumeTimerOnConnect(server, ROOM);
    expect(store.getStageTimer(ROOM).deadlineAt).toBeNull();
    await sleep(450);
    expect(notices()).toBe(1);
    // 마감 뒤에도 식당은 다시 고를 수 있다
    expect(store.isPastDeadline(ROOM)).toBe(false);
    store.deleteRoom(ROOM);
  });

  it('마감 시각이 지난 표는 타이머 처리 전이라도 받지 않는다', () => {
    const { store, h } = setup(180_000);
    const ROOM = 'announcement:706';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    store.getRoom(ROOM)!.deadlineAt = Date.now() - 1;
    const { client, sent } = fakeClient();
    expect(h.rejectIfLocked(client, ROOM, 'pick-menu')).toBe(true);
    expect(sent[0]).toEqual({
      ev: 'action-rejected',
      payload: expect.objectContaining({ reason: 'deadline', stage: 'menu' }),
    });
    store.deleteRoom(ROOM);
  });

  it('이전 단계 번호로 보낸 표와 준비는 받지 않고 지금 상태를 다시 보낸다', () => {
    const { store, h } = setup(180_000);
    const ROOM = 'announcement:707';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    const seq = store.getStageSeq(ROOM);
    const { client, sent } = fakeClient();
    expect(h.rejectIfLocked(client, ROOM, 'pick-menu', seq - 1)).toBe(true);
    expect(sent[0].payload.reason).toBe('stale-stage');
    expect(sent.find((s) => s.ev === 'stage-changed')?.payload).toEqual(
      expect.objectContaining({ stage: 'menu', stageSeq: seq, snapshot: true }),
    );
    // 지금 번호이거나 번호가 없으면(옛 화면) 받는다
    expect(h.rejectIfLocked(client, ROOM, 'pick-menu', seq)).toBe(false);
    expect(h.rejectIfLocked(client, ROOM, 'pick-menu')).toBe(false);

    const ready = fakeClient('sock-2');
    h.handleReadyState(
      Object.assign(ready.client, {
        nsp: { to: () => ({ emit: () => {} }) },
      }) as never,
      { isReady: true, stageSeq: seq - 1 },
      ROOM,
      { userId: '1', username: 'u1' } as never,
    );
    expect(store.getParticipants(ROOM).get('1')!.ready).toBe(false);
    expect(
      ready.sent.find((s) => s.ev === 'action-rejected')?.payload.reason,
    ).toBe('stale-stage');
    store.deleteRoom(ROOM);
  });

  it('연장은 단계마다 방 3번·한 사람 2번, 누가 늘렸는지와 남은 횟수를 알린다', () => {
    const { store, h, sent, server } = setup(180_000);
    store.stageExtendGapMs = 0;
    const ROOM = 'announcement:708';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    const before = store.getStageTimer(ROOM).deadlineAt!;
    const { client, sent: mine } = fakeClient();
    const reasons = () =>
      mine
        .filter((s) => s.ev === 'action-rejected')
        .map((s) => s.payload.reason);
    h.handleExtendStage(server, client, ROOM, { userId: '1' } as never);
    const t = sent.filter((s) => s.ev === 'stage-timer').pop()!.payload;
    expect(t.deadlineAt).toBe(before + 500);
    expect(t.extendsLeft).toBe(2);
    expect(t.extended).toBe(false);
    expect(t.message).toBe(
      '이름1님이 시간을 1초 늘렸어요. (2번 더 늘릴 수 있어요)',
    );
    h.handleExtendStage(server, client, ROOM, { userId: '1' } as never);
    // 한 사람은 두 번까지
    h.handleExtendStage(server, client, ROOM, { userId: '1' } as never);
    expect(reasons()).toEqual(['extend-user-limit']);
    h.handleExtendStage(server, client, ROOM, { userId: '2' } as never);
    const last = sent.filter((s) => s.ev === 'stage-timer').pop()!.payload;
    expect(last.extendsLeft).toBe(0);
    expect(last.extended).toBe(true);
    expect(last.message).toBe(
      '이름2님이 시간을 1초 늘렸어요. (이번 단계 연장은 다 썼어요)',
    );
    h.handleExtendStage(server, client, ROOM, { userId: '2' } as never);
    expect(reasons()).toEqual(['extend-user-limit', 'extend-limit']);
    expect(store.getStageTimer(ROOM).deadlineAt).toBe(before + 1500);
    // 새 라운드면 다시 늘릴 수 있다
    store.startStageClock(ROOM);
    expect(store.extendStage(ROOM, '1')).toBe('ok');
    store.deleteRoom(ROOM);
  });

  it('동시에 누른 연장은 한 번만 늘린다', () => {
    const { store } = setup(180_000);
    const ROOM = 'announcement:718';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    const before = store.getStageTimer(ROOM).deadlineAt!;
    expect(store.extendStage(ROOM, '1')).toBe('ok');
    expect(store.extendStage(ROOM, '2')).toBe('just-extended');
    expect(store.extendStage(ROOM, '1')).toBe('just-extended-self');
    expect(store.getStageTimer(ROOM).deadlineAt).toBe(before + 500);
    expect(store.getStageTimer(ROOM).extendedByUser).toEqual({ '1': 1 });
    expect(store.getStageTimer(ROOM).extendPerUser).toBe(2);
    store.deleteRoom(ROOM);
  });

  it('옛 스냅샷에서 이미 연장한 단계는 더 늘리지 않는다', () => {
    const { store } = setup(180_000);
    const ROOM = 'announcement:719';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    const room = store.getRoom(ROOM)!;
    room.extended = true;
    room.extendCount = undefined;
    expect(store.extendStage(ROOM, '1')).toBe('limit');
    expect(store.getStageTimer(ROOM).extendsLeft).toBe(0);
    store.deleteRoom(ROOM);
  });

  it('단계마다 기본 시간이 다르고, 설정으로 덮어쓸 수 있다', () => {
    const store = new RoomStoreService(quiet as never);
    store.stageTimerMs = undefined;
    expect(store.stageDurationMs('date')).toBe(60_000);
    expect(store.stageDurationMs('time')).toBe(45_000);
    expect(store.stageDurationMs('location')).toBe(90_000);
    expect(store.stageDurationMs('location-vote')).toBe(45_000);
    expect(store.stageDurationMs('exclude-menu')).toBe(45_000);
    expect(store.stageDurationMs('menu')).toBe(45_000);
    expect(store.stageDurationMs('restaurant')).toBe(90_000);
    process.env.ROOM_STAGE_TIMER_SECONDS_LOCATION_VOTE = '20';
    expect(store.stageDurationMs('location-vote')).toBe(20_000);
    delete process.env.ROOM_STAGE_TIMER_SECONDS_LOCATION_VOTE;
    store.stageTimerMs = 120_000;
    expect(store.stageDurationMs('menu')).toBe(120_000);
    store.stageTimerMs = 0;
    expect(store.isTimedStage('menu')).toBe(false);
  });

  it('3명 이상 방에서 한 명만 남으면 남은 시간을 한 번 줄이고, 누가 남았는지는 말하지 않는다', () => {
    const { store, h, sent, server } = setup(180_000);
    store.stageLastOneMs = 30_000;
    const ROOM = 'announcement:720';
    seed(store, ROOM, ['1', '2', '3']);
    toMenu(store, ROOM);
    const seq = store.getStageSeq(ROOM);
    const nsp = server as never;
    const ready = (u: string, isReady = true) => {
      const { client } = fakeClient();
      (client as unknown as { nsp: unknown }).nsp = nsp;
      h.handleReadyState(client, { isReady, stageSeq: seq }, ROOM, {
        userId: u,
        username: u,
      } as never);
    };
    ready('1');
    expect(store.getStageTimer(ROOM).deadlineAt! - Date.now()).toBeGreaterThan(
      100_000,
    );
    ready('2');
    const left = store.getStageTimer(ROOM).deadlineAt! - Date.now();
    expect(left).toBeLessThanOrEqual(30_000);
    expect(left).toBeGreaterThan(25_000);
    const msg = sent.filter((s) => s.ev === 'stage-timer').pop()!.payload;
    expect(msg.shortened).toBe(true);
    expect(msg.message).toBe('한 명만 남아서 남은 시간을 30초로 줄였어요.');
    // 남은 사람은 늘릴 수 있다
    expect(store.extendStage(ROOM, '3')).toBe('ok');
    const extended = store.getStageTimer(ROOM).deadlineAt!;
    // 준비를 풀었다 다시 해도 또 줄이지 않는다
    ready('2', false);
    ready('2');
    expect(store.getStageTimer(ROOM).deadlineAt).toBe(extended);
    store.deleteRoom(ROOM);
  });

  it('남은 사람이 직접 늘렸으면 줄이지 않는다', () => {
    const { store } = setup(180_000);
    const ROOM = 'announcement:723';
    seed(store, ROOM, ['1', '2', '3']);
    toMenu(store, ROOM);
    expect(store.extendStage(ROOM, '3')).toBe('ok');
    const at = store.getStageTimer(ROOM).deadlineAt;
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    expect(store.shortenForLastOne(ROOM)).toBe(false);
    expect(store.getStageTimer(ROOM).deadlineAt).toBe(at);
    store.deleteRoom(ROOM);
  });

  it('줄인 마감에 맞춰 마감 이벤트가 한 번 울리고, 스냅샷에 횟수가 남는다', async () => {
    const { store } = setup(180_000);
    store.stageLastOneMs = 200;
    store.stageExtendGapMs = 0;
    const ROOM = 'announcement:724';
    seed(store, ROOM, ['1', '2', '3']);
    toMenu(store, ROOM);
    expect(store.extendStage(ROOM, '1')).toBe('ok');
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    expect(store.shortenForLastOne(ROOM)).toBe(true);
    const room = store.getRoom(ROOM)!;
    const back = deserializeRoom(serializeRoom(room))!;
    expect(back.shortened).toBe(true);
    expect(back.extendCount).toBe(1);
    expect(back.extendedByUser).toEqual({ '1': 1 });
    const fired: unknown[] = [];
    store.getEventEmitter().on('stage-deadline', (e) => fired.push(e));
    await sleep(450);
    expect(fired).toHaveLength(1);
    store.deleteRoom(ROOM);
  });

  it('2명 방이나 마지막 식당 단계는 한 명 남아도 줄이지 않는다', () => {
    const { store } = setup(180_000);
    const ROOM = 'announcement:721';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    store.updateParticipantReadyState(ROOM, '1', true);
    expect(store.shortenForLastOne(ROOM)).toBe(false);
    store.deleteRoom(ROOM);
    const R3 = 'announcement:722';
    seed(store, R3, ['1', '2', '3']);
    toMenu(store, R3);
    store.getRoom(R3)!.stage = 'restaurant';
    store.updateParticipantReadyState(R3, '1', true);
    store.updateParticipantReadyState(R3, '2', true);
    expect(store.shortenForLastOne(R3)).toBe(false);
    store.deleteRoom(R3);
  });

  it('재시작으로 되살린 방은 남은 마감을 다시 건다(너무 짧으면 조금 늘림)', () => {
    const { store } = setup(180_000);
    const ROOM = 'announcement:709';
    seed(store, ROOM, ['1', '2']);
    toMenu(store, ROOM);
    const room = store.getRoom(ROOM)!;
    room.deadlineAt = Date.now() + 1000;
    const json = serializeRoom(room);
    expect(deserializeRoom(json)!.deadlineAt).toBe(room.deadlineAt);
    store.deleteRoom(ROOM);

    const other = setup(180_000).store;
    // 스냅샷 하나 되살리기는 재시작 복원(RoomRestorer)이 가진다
    (
      other as unknown as {
        restorer: { restoreSnapshot(id: string, j: string): string };
      }
    ).restorer.restoreSnapshot(ROOM, json);
    const t = other.getStageTimer(ROOM);
    expect(t.stageSeq).toBe(room.stageSeq);
    expect(t.deadlineAt!).toBeGreaterThanOrEqual(Date.now() + 29_000);
    other.deleteRoom(ROOM);
  });
});
