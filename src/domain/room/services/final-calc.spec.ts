/** 단계별 확정값 계산 규칙(A11). 지금 동작을 그대로 적는다 */
import { RoomStoreService } from './room.service';
import { DateService } from 'src/domain/date/services/date.service';
import { LocationService } from 'src/domain/location/services/location.service';
import { ExcludeMenuService } from 'src/domain/exclude-menu/services/exclude-menu.service';
import { MenuService } from 'src/domain/menu/services/menu.service';

const quiet = { log: () => {}, error: () => {}, warn: () => {} };
const R = 'invitation:1';

function setup(users = ['1', '2']) {
  const store = new RoomStoreService(quiet as never, {} as never);
  const room = store.ensureRoom(R);
  for (const u of users) store.addParticipant(R, u, `u${u}`);
  return { store, room };
}

describe('calculateFinalDate: 모두 고른 날짜 중 가장 이른 날', () => {
  const pick = (byUser: Record<string, string[]>) => {
    const { store, room } = setup();
    room.date = { pickedByUser: new Map(Object.entries(byUser)) };
    return new DateService(store).calculateFinalDate(R);
  };

  it('단계 상태나 고른 사람이 없으면 undefined', () => {
    const { store } = setup();
    expect(new DateService(store).calculateFinalDate(R)).toBeUndefined();
    expect(pick({})).toBeUndefined();
  });

  it('한 명이면 그 사람이 고른 가장 이른 날', () => {
    expect(pick({ '1': ['2026-12-11', '2026-12-09'] })).toBe('2026-12-09');
  });

  it('교집합 중 가장 이른 날. 문자열 순서가 아니라 날짜 순서다', () => {
    expect(
      pick({
        '1': ['2026-12-10', '2026-12-09', '2026-12-12'],
        '2': ['2026-12-12', '2026-12-10', '2026-12-09'],
      }),
    ).toBe('2026-12-09');
    expect(
      pick({
        '1': ['2026-1-5', '2026-01-10'],
        '2': ['2026-1-5', '2026-01-10'],
      }),
    ).toBe('2026-1-5');
  });

  it('겹치는 날이 없으면 undefined', () => {
    expect(pick({ '1': ['2026-12-09'], '2': ['2026-12-10'] })).toBeUndefined();
  });

  it('날짜로 읽을 수 없는 값은 읽히는 날짜 뒤로, 그들끼리는 글자 순서', () => {
    expect(pick({ '1': ['나', '가'] })).toBe('가');
    expect(pick({ '1': ['나', '2026-12-30'] })).toBe('2026-12-30');
  });
});

describe('calculateFinalLocation: 표가 가장 많은 후보', () => {
  const cand = (id: string) => ({ id, label: id, ref: { query: id } });
  const vote = (votes: Record<string, string[]>) => {
    const { store, room } = setup();
    room.location = {
      candidates: new Map(['a', 'b', 'c'].map((id) => [id, cand(id)])),
      votes: new Map(Object.entries(votes).map(([k, v]) => [k, new Set(v)])),
      maxCandidates: 10,
    };
    return new LocationService(store).calculateFinalLocation(R)?.id;
  };

  it('가장 많이 받은 후보', () => {
    expect(vote({ a: ['1'], b: ['1', '2'] })).toBe('b');
  });

  it('동점이면 먼저 올라온 후보, 표가 없으면 undefined', () => {
    expect(vote({ c: ['1'], a: ['2'] })).toBe('a');
    expect(vote({})).toBeUndefined();
  });
});

describe('calculateFinalExclusions: 지금 참여자들이 뺀 메뉴의 합집합', () => {
  it('같은 메뉴는 한 번만, 나간 사람이 뺀 메뉴는 넣지 않는다', () => {
    const { store, room } = setup(['1', '2']);
    const m = (code: string) => ({ code, label: code });
    room.stage = 'exclude-menu';
    room.excludeMenu = {
      userExclusions: new Map([
        [
          '1',
          new Map([
            ['A', m('A')],
            ['B', m('B')],
          ]),
        ],
        [
          '2',
          new Map([
            ['B', m('B')],
            ['C', m('C')],
          ]),
        ],
        ['9', new Map([['Z', m('Z')]])],
      ]),
      maxExclusionsPerUser: 5,
    };
    const codes = new ExcludeMenuService(store)
      .calculateFinalExclusions(R)
      .map((x) => x.code);
    expect(codes).toEqual(['A', 'B', 'C']);
  });

  it('메뉴 제외 단계가 아니면 빈 목록', () => {
    const { store } = setup();
    expect(new ExcludeMenuService(store).calculateFinalExclusions(R)).toEqual(
      [],
    );
  });
});

describe('calculateFinalMenu: 표가 가장 많은 메뉴(이름으로 센다)', () => {
  const vote = (votes: Record<string, string[]>) => {
    const { store, room } = setup();
    room.stage = 'menu';
    room.menu = {
      availableMenus: ['초밥', '국밥', '라멘'].map((label, i) => ({
        code: `0${i}`,
        label,
      })),
      menuPerUserSelections: new Map(
        Object.entries(votes).map(([k, v]) => [k, new Set(v)]),
      ),
      maxMenusPerUser: 3,
    };
    return new MenuService(store).calculateFinalMenu(R)?.label;
  };

  it('가장 많이 받은 메뉴, 동점이면 메뉴판 앞쪽', () => {
    expect(vote({ 국밥: ['1', '2'], 초밥: ['1'] })).toBe('국밥');
    expect(vote({ 라멘: ['1'], 국밥: ['2'] })).toBe('국밥');
  });

  it('메뉴판에 없는 이름의 표는 세지 않고, 표가 없으면 undefined', () => {
    expect(vote({ 짜장면: ['1', '2'] })).toBeUndefined();
    expect(vote({})).toBeUndefined();
  });
});
