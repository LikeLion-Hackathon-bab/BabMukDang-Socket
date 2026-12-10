/**
 * 방 핸들러가 보내는 ready-state-changed·action-rejected payload 를 글자 그대로 확인한다(#214).
 * 헬퍼로 모은 뒤에도 화면이 받는 JSON 이 바이트까지 같아야 한다.
 */
import type { Server, Socket } from 'socket.io';
import { RoomHandlers } from './room.gateway';
import { AnnouncementStageMap } from 'src/domain/common/types/stage';

const ROOM = 'announcement:1';
const WATCH = new Set(['ready-state-changed', 'action-rejected']);

function setup(over: Record<string, unknown> = {}) {
  const sent: string[] = [];
  const record = (to: string) => (ev: string, payload: unknown) => {
    if (WATCH.has(ev)) sent.push(`${to} ${ev} ${JSON.stringify(payload)}`);
  };
  const me = { userId: '1', username: '나', ready: true };
  const store = {
    getStage: () => 'location-vote',
    getStageSeq: () => 4,
    isPastDeadline: () => false,
    isLocked: () => false,
    getStageState: jest.fn(),
    getFinalState: () => ({}),
    getRoom: () => undefined,
    getParticipants: () => new Map([['1', me]]),
    getParticipantReadyCount: () => 2,
    getParticipantCount: () => 3,
    updateParticipantReadyState: () => true,
    recoordinate: () => 'ok',
    rerollMenu: () => 'ok',
    extendStage: () => 'limit',
    recoordinateMax: 2,
    recoordinatePerUser: 1,
    menuRerollMax: 1,
    menuRerollsLeft: () => 0,
    startStageClock: jest.fn(),
    getStageTimer: () => ({}),
    shortenIfLastOne: () => false,
    getEventEmitter: () => ({ emit: jest.fn() }),
    ...over,
  };
  const handlers = new RoomHandlers(
    {
      log: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as never,
    store as never,
    {} as never,
  );
  const client = {
    id: 'c1',
    emit: record('me'),
    nsp: { to: () => ({ emit: record('room') }) },
  } as unknown as Socket;
  const server = { to: () => ({ emit: record('room') }) } as unknown as Server;
  return { handlers, client, server, sent, me };
}
const user = { userId: '1', username: '나' } as never;

describe('방 핸들러 payload(바이트 그대로)', () => {
  it('준비: 옛 단계 번호, 저장 대기로 거부, 받음', () => {
    // 옛 번호면 거절하고 방 상태를 다시 보낸다(sendRoomSnapshot 의 준비 수 포함)
    let t = setup({
      getRoom: () => ({
        stage: 'location-vote',
        participants: new Map(),
        final: {},
      }),
    });
    t.handlers.handleReadyState(
      t.client,
      { isReady: true, stageSeq: 3 },
      ROOM,
      user,
    );
    expect(t.sent).toEqual([
      'me action-rejected {"reason":"stale-stage","stage":"location-vote","message":"지금 단계에서는 바꿀 수 없어요."}',
      'me ready-state-changed {"readyCount":2,"participantCount":3}',
      'me ready-state-changed {"readyCount":2,"participantCount":3}',
    ]);
    t = setup({ updateParticipantReadyState: () => false });
    t.handlers.handleReadyState(t.client, { isReady: true }, ROOM, user);
    expect(t.sent).toEqual([
      'me ready-state-changed {"readyCount":2,"participantCount":3}',
    ]);
    t = setup();
    t.handlers.handleReadyState(t.client, { isReady: false }, ROOM, user);
    expect(t.sent).toEqual([
      'room ready-state-changed {"readyCount":2,"participantCount":3}',
    ]);
  });

  it('잠금 거부: 다른 단계, 마감 지남, 모두 준비', () => {
    const t = setup({ getStage: () => 'menu' });
    t.handlers.rejectIfLocked(t.client, ROOM, 'vote-location');
    const a = setup({ isPastDeadline: () => true });
    a.handlers.rejectIfLocked(a.client, ROOM, 'vote-location');
    const b = setup({ isLocked: () => true });
    b.handlers.rejectIfLocked(b.client, ROOM);
    expect([...t.sent, ...a.sent, ...b.sent]).toEqual([
      'me action-rejected {"reason":"stale-stage","stage":"menu","message":"지금 단계에서는 바꿀 수 없어요."}',
      'me action-rejected {"reason":"deadline","stage":"location-vote","message":"시간이 끝나서 지금은 바꿀 수 없어요."}',
      'me action-rejected {"reason":"locked","stage":"location-vote","message":"모두 준비해서 지금은 바꿀 수 없어요."}',
    ]);
  });

  it('다시 고르기: 거부 이유별 문구와 성공 뒤 준비 0', () => {
    const out: string[] = [];
    for (const r of ['limit', 'user-limit', 'locked']) {
      const t = setup({ recoordinate: () => r });
      t.handlers.handleRecoordinate(
        t.server,
        t.client,
        ROOM,
        user,
        { stage: 'date' },
        AnnouncementStageMap,
      );
      out.push(...t.sent);
    }
    const ok = setup();
    ok.handlers.handleRecoordinate(
      ok.server,
      ok.client,
      ROOM,
      user,
      { stage: 'location-vote' },
      AnnouncementStageMap,
    );
    out.push(...ok.sent);
    expect(out).toEqual([
      'me action-rejected {"reason":"recoordinate-limit","stage":"location-vote","message":"다시 고르기는 대기실마다 2번까지 할 수 있어요."}',
      'me action-rejected {"reason":"recoordinate-user-limit","stage":"location-vote","message":"다시 고르기는 한 사람이 1번까지 할 수 있어요."}',
      'me action-rejected {"reason":"recoordinate-locked","stage":"location-vote","message":"모두 준비해서 지금은 돌아갈 수 없어요."}',
      'room ready-state-changed {"readyCount":0,"participantCount":3}',
    ]);
  });

  it('메뉴 다시 추천·시간 늘리기', () => {
    const no = setup({ rerollMenu: () => 'limit', getStage: () => 'menu' });
    no.handlers.handleRerollMenu(no.server, no.client, ROOM, user);
    const ok = setup({ getStage: () => 'menu' });
    ok.handlers.handleRerollMenu(ok.server, ok.client, ROOM, user);
    const ext = setup();
    ext.handlers.handleExtendStage(ext.server, ext.client, ROOM, user);
    expect([...no.sent, ...ok.sent, ...ext.sent]).toEqual([
      'me action-rejected {"reason":"reroll-limit","stage":"menu","message":"메뉴 다시 추천받기는 대기실마다 1번까지 할 수 있어요."}',
      'room ready-state-changed {"readyCount":0,"participantCount":3}',
      'me action-rejected {"reason":"extend-limit","stage":"location-vote","message":"이번 단계 연장은 다 썼어요."}',
    ]);
  });

  it('다시 들어온 사람의 준비 풀기: 바뀌면 방 전체, 아니면 본인', () => {
    const a = setup();
    a.handlers.syncReadyOnReconnect(a.server, a.client, ROOM, '1');
    const b = setup();
    b.me.ready = false;
    b.handlers.syncReadyOnReconnect(b.server, b.client, ROOM, '1');
    expect([...a.sent, ...b.sent]).toEqual([
      'room ready-state-changed {"readyCount":2,"participantCount":3}',
      'me ready-state-changed {"readyCount":2,"participantCount":3}',
    ]);
  });
});
