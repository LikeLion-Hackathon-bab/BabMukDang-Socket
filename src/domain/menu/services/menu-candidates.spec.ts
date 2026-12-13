import { RoomStoreService } from 'src/domain/room/services/room.service';
import { MenuService } from './menu.service';
import {
  blockedByAllergy,
  buildMenuBallot,
  FALLBACK_MENUS,
  likedBy,
  isBallotMenu,
  kindOf,
  MAX_SAME_KIND,
  MENU_BALLOT_SIZE,
  profileOf,
  shuffledExtraMenus,
  tasteScore,
} from './menu-candidates';
import { placeMenus } from '../data/place-menu';
import { EXTRA_MENU_PROFILE } from '../data/extra-menu-profile';
import { heavyForBreakfast } from '../data/breakfast-heavy';

const food = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    code: `0101400${i}`,
    label: `메뉴${i}`,
  }));

describe('메뉴 투표 후보 거르기', () => {
  it('음식이 아닌 분류와 이름 없는 코드를 뺀다', () => {
    const junk = [
      { code: '00000000', label: '식별불가' },
      { code: '00000001', label: 'blank1' },
      { code: '00000002', label: 'blank2' },
      { code: 'spoon', label: '숟가락' },
      { code: '15011018', label: 'test1' },
      { code: '15011019', label: 'test3' },
      { code: '99999999', label: '' },
      { code: '99999998' },
      { code: '99999997', label: '99999997' },
      { code: '', label: '이름만' },
    ];
    junk.forEach((m) => expect(isBallotMenu(m)).toBe(false));
    expect(isBallotMenu({ code: '05011001', label: '비빔밥' })).toBe(true);
  });

  it('거른 뒤 모자라면 다음 추천 항목으로 채워 6개를 유지한다', () => {
    const rec = [
      { code: '00000000', label: '식별불가' },
      ...food(2),
      { code: 'spoon', label: '숟가락' },
      { code: '00000001', label: 'blank1' },
      ...food(6).slice(2),
    ];
    const out = buildMenuBallot(rec);
    expect(out).toHaveLength(MENU_BALLOT_SIZE);
    expect(out.map((m) => m.label)).toEqual(food(6).map((m) => m.label));
  });

  it('추천이 다 걸러지거나 비면 기본 메뉴로 채우고 제외 메뉴·중복은 넣지 않는다', () => {
    const rec = [
      { code: '00000002', label: 'blank2' },
      { code: '05011001', label: '비빔밥' },
      { code: '05011001', label: '비빔밥' },
    ];
    const out = buildMenuBallot(rec, [FALLBACK_MENUS[0]]);
    expect(out).toHaveLength(MENU_BALLOT_SIZE);
    expect(out[0]).toEqual({
      code: '05011001',
      label: '비빔밥',
      recommended: true,
    });
    expect(out.map((m) => m.code)).not.toContain(FALLBACK_MENUS[0].code);
    // 추천에서 온 것은 1개, 나머지는 기본 메뉴
    expect(out.map((m) => m.recommended)).toEqual([
      true,
      ...Array(MENU_BALLOT_SIZE - 1).fill(false),
    ]);
    expect(new Set(out.map((m) => m.code)).size).toBe(out.length);
    expect(buildMenuBallot(undefined)).toHaveLength(MENU_BALLOT_SIZE);
    expect(buildMenuBallot(undefined).every((m) => !m.recommended)).toBe(true);
  });

  it('메뉴 단계 초기 상태가 추천 서버 응답을 걸러서 투표에 올린다', async () => {
    const store = new RoomStoreService({
      log: () => {},
      error: () => {},
      warn: () => {},
    } as never);
    store.seedFromAnnouncement('announcement:1', {
      participants: [{ userId: '1', userName: 'a' }],
      recentMenu: [],
    } as never);
    const svc = new MenuService(store);
    // 05011001 은 아침에 뒤로 가는 메뉴다. CI 시각과 상관없게 한국 시각 낮으로 둔다
    svc.now = () => Date.parse('2026-12-12T12:00:00+09:00');
    const original = global.fetch;
    let body: { top_k?: number } = {};
    global.fetch = jest.fn((_url: unknown, init?: { body?: string }) => {
      body = JSON.parse(init?.body ?? '{}') as { top_k?: number };
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            recommendations: [
              { code: '00000000', label: '식별불가' },
              { code: '15011018', label: 'test1' },
              { code: '05011001', label: '비빔밥' },
              { code: '12345678' },
            ],
          }),
      });
    }) as unknown as typeof fetch;
    try {
      const state = await (
        svc as unknown as {
          createInitialState: (id: string) => Promise<{
            availableMenus: { code: string; label: string }[];
          }>;
        }
      ).createInitialState('announcement:1');
      expect(body.top_k).toBeGreaterThan(MENU_BALLOT_SIZE);
      expect(state.availableMenus).toHaveLength(MENU_BALLOT_SIZE);
      expect(state.availableMenus[0].label).toBe('비빔밥');
      expect(state.availableMenus.map((m) => m.label)).not.toContain(
        '식별불가',
      );
    } finally {
      global.fetch = original;
    }
  });
});

describe('메뉴 투표 후보: 식사 메뉴와 참여자 취향', () => {
  const rec = [
    { code: '13011012', label: '단무지' }, // 곁들이
    { code: '01011001', label: '쌀밥' }, // 곁들이
    { code: '10011002', label: '새우튀김' }, // 곁들이
    { code: '02011029', label: '짬뽕' }, // 중식, 갑각류
    { code: '01016011', label: '연어초밥' }, // 일식, 생선
    { code: '04017001', label: '된장찌개' },
    { code: '02011001', label: '간자장' }, // 중식
    { code: '10012003', label: '돈가스' }, // 일식·분식
    { code: '06012005', label: '불고기' },
  ];

  it('반찬·김치·밥 같은 곁들이는 올리지 않는다', () => {
    const out = buildMenuBallot(rec);
    const labels = out.map((m) => m.label);
    expect(labels).not.toContain('단무지');
    expect(labels).not.toContain('쌀밥');
    expect(labels).not.toContain('새우튀김');
    expect(out).toHaveLength(MENU_BALLOT_SIZE);
  });

  it('한 명이라도 알레르기가 있으면 그 재료 메뉴를 뺀다(직접 입력한 글자 포함)', () => {
    const out = buildMenuBallot(rec, [], MENU_BALLOT_SIZE, [
      { allergies: ['90020005'] }, // 갑각류
      { customAllergies: ['연어'] },
    ]);
    const labels = out.map((m) => m.label);
    expect(labels).not.toContain('짬뽕');
    expect(labels).not.toContain('연어초밥');
    // 기본 메뉴로 채울 때도 같은 규칙
    expect(labels).not.toContain('해물칼국수');
    expect(labels).not.toContain('연어초밥');
  });

  it('좋아하는 종류는 위로, 싫어하는 종류는 아래로 보낸다', () => {
    const out = buildMenuBallot(rec, [], MENU_BALLOT_SIZE, [
      { likes: ['90010002'], dislikes: ['90010003'] }, // 중식 좋아함, 일식 싫어함
      { likes: ['90010002'] },
    ]);
    const labels = out.map((m) => m.label);
    expect(labels.slice(0, 2)).toEqual(['짬뽕', '간자장']);
    // 둘 다 좋아하는 중식 새 메뉴(D-RECO C2)가 위로 올라와 싫어하는 돈가스는 아예 빠질 수 있다.
    // 올라와 있다면 불고기보다 뒤다
    const katsu = labels.indexOf('돈가스');
    expect(katsu === -1 || katsu > labels.indexOf('불고기')).toBe(true);
  });

  it('취향이 없으면 추천 순서를 그대로 지킨다', () => {
    const out = buildMenuBallot(rec);
    expect(out.map((m) => m.label).slice(0, 3)).toEqual([
      '짬뽕',
      '연어초밥',
      '된장찌개',
    ]);
  });

  it('추천이 없고 알레르기가 많아도 기본 메뉴로 6개를 채운다', () => {
    const out = buildMenuBallot(
      [],
      [{ code: '04017001', label: '된장찌개' }],
      MENU_BALLOT_SIZE,
      [{ allergies: ['90020001', '90020007', '90020005', '90020006'] }],
    );
    expect(out).toHaveLength(MENU_BALLOT_SIZE);
    expect(out.map((m) => m.label)).not.toContain('된장찌개');
  });
  it('유제품 알레르기 참여자가 있으면 하이라이스·카레라이스·돈가스를 올리지 않는다', () => {
    const dairy = [
      { code: '01015019', label: '하이라이스' },
      { code: '01015013', label: '카레라이스' },
      { code: '10012003', label: '돈가스' },
      { code: '04017001', label: '된장찌개' },
    ];
    const out = buildMenuBallot(dairy, [], MENU_BALLOT_SIZE, [
      { allergies: ['90020002'] }, // 유제품
      { likes: ['90010003'] },
    ]).map((m) => m.code);
    expect(out).not.toContain('01015019');
    expect(out).not.toContain('01015013');
    expect(out).not.toContain('10012003');
    expect(out).toContain('04017001');
    expect(out).toHaveLength(MENU_BALLOT_SIZE);
    // 유제품 알레르기가 없으면 그대로 올린다
    const none = buildMenuBallot(dairy, [], MENU_BALLOT_SIZE, [
      { allergies: [] },
    ]).map((m) => m.code);
    expect(none).toEqual(
      expect.arrayContaining(['01015019', '01015013', '10012003']),
    );
  });
  it('유제품 알레르기면 규카츠·히레카츠·가츠동도, 생선 알레르기면 메밀국수도 올리지 않는다', () => {
    const menus = [
      { code: '96010011', label: '규카츠' },
      { code: '96010012', label: '히레카츠' },
      { code: '96010003', label: '가츠동' },
      { code: '02011012', label: '메밀국수' },
      { code: '04017001', label: '된장찌개' },
    ];
    const dairy = buildMenuBallot(menus, [], MENU_BALLOT_SIZE, [
      { allergies: ['90020002'] },
    ]).map((m) => m.code);
    expect(dairy).not.toContain('96010011');
    expect(dairy).not.toContain('96010012');
    expect(dairy).not.toContain('96010003');
    expect(dairy).toContain('02011012');
    const fish = buildMenuBallot(menus, [], MENU_BALLOT_SIZE, [
      { allergies: ['90020006'] },
    ]).map((m) => m.code);
    expect(fish).not.toContain('02011012');
    expect(fish).toContain('04017001');
  });

  it('재료 정보가 없는 메뉴는 알레르기 등록자가 있는 방에 올리지 않는다(#97)', () => {
    const unknown = [
      { code: '99999901', label: '미확인 새우튀김' },
      { code: '01015003', label: '소고기국밥' },
    ];
    const withAllergy = buildMenuBallot(unknown, [], MENU_BALLOT_SIZE, [
      { allergies: ['90020005'] },
      { allergies: [] },
    ]).map((m) => m.label);
    expect(withAllergy).not.toContain('미확인 새우튀김');
    expect(withAllergy).toContain('소고기국밥');
    expect(withAllergy).toHaveLength(MENU_BALLOT_SIZE);
    // 알레르기 등록자가 없으면 새 메뉴도 올린다
    const noAllergy = buildMenuBallot(unknown, [], MENU_BALLOT_SIZE, [
      { allergies: [] },
      { likes: ['90010001'] },
    ]).map((m) => m.label);
    expect(noAllergy).toContain('미확인 새우튀김');
  });
  it('직접 입력한 좋아하는 음식은 이름에 있으면 앞으로, 못 먹는 음식은 뒤로 보낸다', () => {
    const rec = [
      { code: '99999911', label: '김치볶음밥' },
      { code: '99999912', label: '로제떡볶이' },
      { code: '99999913', label: '오이냉국수' },
    ];
    const out = buildMenuBallot(rec, [], 3, [
      { customLikes: ['떡볶이'], customDislikes: ['오이'] },
    ]).map((m) => m.label);
    expect(out).toEqual(['로제떡볶이', '김치볶음밥', '오이냉국수']);
    expect(
      tasteScore('99999912', [{ customLikes: [' 떡볶이 '] }], '로제떡볶이'),
    ).toBe(1);
    expect(
      tasteScore('99999912', [{ customLikes: ['  '] }], '로제떡볶이'),
    ).toBe(0);
    // 한 글자는 세지 않는다(파스타·파전이 '파'에 걸리지 않게)
    expect(
      tasteScore('99999911', [{ customDislikes: ['밥'] }], '김치볶음밥'),
    ).toBe(0);
    // 같은 사람이 코드와 글자로 둘 다 맞아도 한 번만 센다
    expect(
      tasteScore(
        '01014001',
        [{ likes: ['90010001'], customLikes: ['계란'] }],
        '계란말이',
      ),
    ).toBe(1);
  });

  describe('약속 장소가 식당일 때(식당 종류 메뉴 먼저)', () => {
    const sushi = placeMenus('sushi');
    const ai = [
      { code: '04017001', label: '된장찌개' },
      { code: '01016010', label: '연어롤' },
      { code: '02011029', label: '짬뽕' },
    ];

    it('식당 종류 메뉴로 메뉴판을 먼저 채우고 fitsPlace 를 붙인다', () => {
      const out = buildMenuBallot(ai, [], undefined, [], sushi);
      expect(out).toHaveLength(MENU_BALLOT_SIZE);
      expect(out.every((m) => m.fitsPlace)).toBe(true);
      // AI 도 추천한 연어롤은 같은 점수 안에서 앞으로, recommended 도 유지
      expect(out[0]).toEqual({
        code: '01016010',
        label: '연어롤',
        recommended: true,
        fitsPlace: true,
      });
      expect(out.map((m) => m.label)).not.toContain('된장찌개');
    });

    it('AI 가 넓은 종류(일식) 메뉴를 추천해도 그 식당 종류(초밥) 메뉴가 먼저다', () => {
      const out = buildMenuBallot(
        [{ code: '10012003', label: '돈가스' }],
        [],
        undefined,
        [],
        sushi,
      );
      expect(out.map((m) => m.label)).not.toContain('돈가스');
      expect(out[0].label).toBe('모둠초밥');
    });

    it('식당 종류 메뉴가 모자라면 AI 추천·기본 메뉴로 채운다', () => {
      const eel = placeMenus('eel'); // 장어 2개 + 해물·생선
      const out = buildMenuBallot(ai, [], undefined, [], eel.slice(0, 2));
      expect(out.slice(0, 2).map((m) => m.label)).toEqual([
        '장어덮밥',
        '장어초밥',
      ]);
      expect(out.slice(2).every((m) => !m.fitsPlace)).toBe(true);
      expect(out[2].label).toBe('된장찌개');
      expect(out).toHaveLength(MENU_BALLOT_SIZE);
    });

    it('제외한 메뉴·알레르기 메뉴는 식당 종류 메뉴여도 빼고, 취향 점수가 높은 것을 앞에 둔다', () => {
      const out = buildMenuBallot(
        [],
        [{ code: '96010006', label: '모둠초밥' }],
        undefined,
        [{ allergies: ['90020010'], customLikes: ['새우'] }],
        sushi,
      );
      const labels = out.map((m) => m.label);
      expect(labels).not.toContain('모둠초밥');
      for (const m of out)
        expect(profileOf(m.code)?.a ?? []).not.toContain('90020010');
      expect(labels[0]).toContain('새우');
    });

    it('참여자가 싫어하는 쪽 식당 종류 메뉴는 먼저 올리지 않는다', () => {
      const out = buildMenuBallot(
        [],
        [],
        undefined,
        [{ customDislikes: ['장어'] }],
        placeMenus('eel'),
      );
      expect(out.map((m) => m.label)).not.toContain('장어덮밥');
      expect(out.map((m) => m.label)).not.toContain('장어초밥');
      expect(out[0].fitsPlace).toBe(true); // 해물·생선은 그대로
    });

    it('식당이 아니면(빈 목록) 예전과 같다', () => {
      expect(buildMenuBallot(ai, [], undefined, [], [])).toEqual(
        buildMenuBallot(ai),
      );
    });
  });
});

describe('메뉴 투표 후보: 소수 취향도 한 칸(AI3-02)', () => {
  const KOREAN = '90010001';
  const WESTERN = '90010004';
  const korean = [
    { code: '04017001', label: '된장찌개' },
    { code: '04013002', label: '갈비탕' },
    { code: '04013015', label: '설렁탕' },
    { code: '04013004', label: '곰탕' },
    { code: '04013014', label: '삼계탕' },
    { code: '04013023', label: '육개장' },
    { code: '04019004', label: '순두부찌개' },
  ];
  const western = [
    { code: '02011023', label: '까르보나라' },
    { code: '02011034', label: '토마토스파게티' },
  ];

  it('한식·한식·양식이면 양식 메뉴가 적어도 한 칸 오른다', () => {
    const out = buildMenuBallot([...korean, ...western], [], MENU_BALLOT_SIZE, [
      { likes: [KOREAN] },
      { likes: [KOREAN] },
      { likes: [WESTERN] },
    ]);
    expect(out).toHaveLength(MENU_BALLOT_SIZE);
    expect(out.map((m) => m.label)).toContain('까르보나라');
    // 한식은 앞 순서 그대로 절반(MAX_SAME_KIND)까지 남는다(D-RECO C3 종류 섞기)
    expect(out.slice(0, MAX_SAME_KIND).map((m) => m.label)).toEqual(
      korean.slice(0, MAX_SAME_KIND).map((m) => m.label),
    );
    expect(out.filter((m) => kindOf(m.code) === KOREAN)).toHaveLength(
      MAX_SAME_KIND,
    );
  });

  it('아침에는 양식 몫이라도 가벼운 칸을 피자로 바꾸지 않고, 가벼운 양식이 있으면 그것을 넣는다', () => {
    const pizza = { code: '93010001', label: '피자' };
    const toast = { code: '91010005', label: '토스트' };
    expect(heavyForBreakfast(pizza.code)).toBe(true);
    expect(heavyForBreakfast(toast.code)).toBe(false);
    const tastes = [
      { likes: [KOREAN] },
      { likes: [KOREAN] },
      { likes: [WESTERN] },
    ];
    const ballot = (menus: typeof korean, breakfast: boolean) =>
      buildMenuBallot(
        menus,
        [],
        MENU_BALLOT_SIZE,
        tastes,
        [],
        [],
        () => 0.5,
        breakfast,
      ).map((m) => m.label);
    // 가벼운 양식을 모두 뺀 방: 양식 몫이 피자뿐이면 낮에는 피자가 오르고, 아침에는 가벼운 칸을 피자로 바꾸지 않는다
    const lightWestern = [
      ...FALLBACK_MENUS,
      ...Object.keys(EXTRA_MENU_PROFILE).map((code) => ({ code, label: code })),
    ].filter(
      (m) => likedBy({ likes: [WESTERN] }, m) && !heavyForBreakfast(m.code),
    );
    const onlyPizza = (breakfast: boolean) =>
      buildMenuBallot(
        [...korean, pizza],
        lightWestern,
        MENU_BALLOT_SIZE,
        tastes,
        [],
        [],
        () => 0.5,
        breakfast,
      ).map((m) => m.label);
    expect(onlyPizza(false)).toContain('피자');
    expect(onlyPizza(true)).not.toContain('피자');
    // 가벼운 양식이 있으면 아침에도 양식 몫 한 칸은 지킨다
    const withToast = ballot([...korean, pizza, toast], true);
    expect(withToast).toContain('토스트');
    expect(withToast).not.toContain('피자');
  });

  it('이미 좋아하는 메뉴가 있으면 바꾸지 않는다', () => {
    const out = buildMenuBallot(
      [...korean.slice(0, 3), western[0], ...korean.slice(3)],
      [],
      MENU_BALLOT_SIZE,
      [{ likes: [KOREAN] }, { likes: [WESTERN] }],
    );
    expect(out.filter((m) => m.label === '까르보나라')).toHaveLength(1);
    expect(out.map((m) => m.label)).not.toContain('토마토스파게티');
  });

  it('다른 참여자가 싫어하는 메뉴로는 채우지 않는다', () => {
    const out = buildMenuBallot([...korean, ...western], [], MENU_BALLOT_SIZE, [
      { likes: [KOREAN], dislikes: [WESTERN] },
      { likes: [WESTERN] },
    ]);
    expect(out.map((m) => m.label)).not.toContain('까르보나라');
    expect(out.map((m) => m.label)).not.toContain('토마토스파게티');
  });

  it('바꾸는 칸은 최대 2칸이고 다른 사람의 하나뿐인 좋아하는 메뉴는 지킨다', () => {
    // 종류 섞기(D-RECO C3)가 끼어들지 않게 앞 6칸을 한식 3 + 중식 3 으로 둔다
    const chinese = [
      { code: '02011029', label: '짬뽕' },
      { code: '01014003', label: '짜장밥' },
      { code: '02011001', label: '간자장' },
    ];
    const out = buildMenuBallot(
      [
        ...korean.slice(0, 3),
        ...chinese,
        western[0],
        { code: '02011020', label: '쌀국수' }, // 아시안
        western[1],
      ],
      [],
      MENU_BALLOT_SIZE,
      [
        { likes: [KOREAN, '90010002'] },
        { likes: [KOREAN, '90010002'] },
        { customLikes: ['간자장'] }, // 하나뿐인 좋아하는 메뉴(맨 뒤 칸)
        { customLikes: ['까르보나라'] },
        { customLikes: ['쌀국수'] },
        { customLikes: ['토마토스파게티'] }, // 세 번째로 빠진 사람: 바꿀 칸이 없다
      ],
    );
    const labels = out.map((m) => m.label);
    expect(labels).toHaveLength(MENU_BALLOT_SIZE);
    expect(labels).toContain('간자장');
    expect(labels).toContain('까르보나라');
    expect(labels).toContain('쌀국수');
    expect(labels).not.toContain('토마토스파게티');
    expect(
      labels.filter((l) => korean.some((k) => k.label === l)),
    ).toHaveLength(MAX_SAME_KIND);
  });

  it('식당 종류 메뉴(fitsPlace) 칸은 바꾸지 않는다', () => {
    const place = korean.slice(0, 6).map((m) => ({ ...m, tier: 0 }));
    const out = buildMenuBallot(
      western,
      [],
      MENU_BALLOT_SIZE,
      [{ likes: [KOREAN] }, { likes: [WESTERN] }],
      place,
    );
    expect(out.every((m) => m.fitsPlace)).toBe(true);
  });

  it('좋아하는 종류를 적지 않은 사람만 있으면 취향 칸 바꾸기를 하지 않는다', () => {
    // 종류 섞기(D-RECO C3)는 취향과 상관없이 하므로 취향이 없을 때와 같은 메뉴판이면 된다
    const out = buildMenuBallot([...korean, ...western], [], MENU_BALLOT_SIZE, [
      { allergies: [] },
      {},
    ]);
    expect(out).toEqual(buildMenuBallot([...korean, ...western]));
  });
});

describe('메뉴 투표 후보: 모자란 칸 채우기와 취향 1칸', () => {
  it('이미 올라 있는 메뉴로 취향이 채워진 사람 몫으로는 바꾸지 않는다', () => {
    const out = buildMenuBallot(
      [
        { code: '04013002', label: '갈비탕' },
        { code: '04013015', label: '설렁탕' },
        { code: '02011034', label: '토마토스파게티' },
      ],
      [],
      2,
      [{ likes: ['90010001'] }, { likes: ['90010004'] }],
      [],
      [{ code: '02011023', label: '까르보나라' }],
    );
    expect(out.map((m) => m.label)).toEqual(['갈비탕', '설렁탕']);
  });
});

describe('새 메뉴(9로 시작) 프로필: Spring extra-meals.tsv 와 같은 규칙', () => {
  const sushi = { code: '96010006', label: '모둠초밥' }; // 일식, 계란·갑각류·조개류 + 싫어함 비린 해산물

  it('알레르기 재료가 겹칠 때만 뺀다', () => {
    expect(blockedByAllergy(sushi, [{ allergies: ['90020002'] }])).toBe(false); // 유제품
    expect(blockedByAllergy(sushi, [{ allergies: ['90020005'] }])).toBe(true); // 갑각류
    expect(blockedByAllergy(sushi, [{ allergies: ['90020001'] }])).toBe(true); // 계란
  });

  it('좋아하는 종류면 +1, 싫어하는 재료면 -2', () => {
    expect(tasteScore(sushi.code, [{ likes: ['90010003'] }])).toBe(1);
    expect(tasteScore(sushi.code, [{ dislikes: ['90020010'] }])).toBe(-2);
  });

  it('Spring 표에 없는 9코드(카페 메뉴 등)는 예전처럼 알레르기 등록자 방에서 뺀다', () => {
    expect(profileOf('91010002')).toBeUndefined(); // 크로플
    expect(
      blockedByAllergy({ code: '91010002', label: '크로플' }, [
        { allergies: ['90020002'] },
      ]),
    ).toBe(true);
  });

  it('알레르기 칸이 없는 줄은 직접 입력한 알레르기만 있어도 뺀다(Spring hasAllergy 와 같다)', () => {
    EXTRA_MENU_PROFILE['99990001'] = {
      m: 1,
      c: ['90010004'],
      a: [],
      allergyKnown: false,
      label: '시험메뉴',
    };
    try {
      const m = { code: '99990001', label: '시험메뉴' };
      expect(blockedByAllergy(m, [{ allergies: ['90020002'] }])).toBe(true);
      expect(blockedByAllergy(m, [{ customAllergies: ['땅콩'] }])).toBe(true);
      expect(blockedByAllergy(m, [{ likes: ['90010004'] }])).toBe(false);
      expect(tasteScore(m.code, [{ likes: ['90010004'] }])).toBe(1);
    } finally {
      delete EXTRA_MENU_PROFILE['99990001'];
    }
  });

  it('초밥집 메뉴판: 유제품 알레르기만 있으면 모둠초밥이 남는다', () => {
    const out = buildMenuBallot(
      [],
      [],
      undefined,
      [{ allergies: ['90020002'] }],
      placeMenus('sushi'),
    ).map((m) => m.label);
    expect(out).toContain('모둠초밥');
  });
});

describe('메뉴 투표 후보: 이름만 다른 같은 음식', () => {
  const soups = [
    { code: '04012004', label: '뼈다귀해장국' },
    { code: '04013003', label: '감자탕' },
    { code: '04013024', label: '뼈해장국' },
    { code: '05012003', label: '돼지고기수육' },
    { code: '94010009', label: '보쌈' },
    { code: '04017001', label: '된장찌개' },
  ];

  it('뼈해장국·뼈다귀해장국·감자탕, 수육·보쌈은 한 칸만 오른다', () => {
    const out = buildMenuBallot(soups, [], MENU_BALLOT_SIZE).map(
      (m) => m.label,
    );
    expect(out.slice(0, 3)).toEqual([
      '뼈다귀해장국',
      '돼지고기수육',
      '된장찌개',
    ]);
    expect(out).not.toContain('감자탕');
    expect(out).not.toContain('뼈해장국');
    expect(out).not.toContain('보쌈');
    expect(out).toHaveLength(MENU_BALLOT_SIZE); // 기본 메뉴로 채운다
  });

  it('제외한 메뉴(감자탕)의 같은 음식도 빼고, 다시 추천받기에 이름만 바뀐 같은 음식이 오르지 않는다', () => {
    const out = buildMenuBallot(
      soups,
      [{ code: '04013003', label: '감자탕' }],
      MENU_BALLOT_SIZE,
    ).map((m) => m.code);
    expect(out).not.toContain('04012004');
    expect(out).not.toContain('04013024');
    // 앞 메뉴판에 수육이 있었으면 보쌈은 새 메뉴가 아니다
    const next = buildMenuBallot(
      soups,
      [{ code: '05012003', label: '돼지고기수육' }],
      MENU_BALLOT_SIZE,
    ).map((m) => m.code);
    expect(next).not.toContain('94010009');
  });
});

/** 시드 있는 무작위(mulberry32). 같은 시드면 같은 순서 */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('메뉴 투표 후보: 새 메뉴와 종류 섞기(D-RECO C2·C3)', () => {
  const WESTERN = '90010004';
  const ASIAN = '90010005';
  // 추천 AI 는 대부분 한식을 준다
  const koreanAi = [
    { code: '04017001', label: '된장찌개' },
    { code: '04013002', label: '갈비탕' },
    { code: '04013015', label: '설렁탕' },
    { code: '04013004', label: '곰탕' },
    { code: '04013014', label: '삼계탕' },
    { code: '04013023', label: '육개장' },
    { code: '04019004', label: '순두부찌개' },
    { code: '01015010', label: '제육덮밥' },
  ];
  const isExtra = (code: string) => !!EXTRA_MENU_PROFILE[code];

  it('새 메뉴 목록은 76개 전부이고 이름이 있으며, 같은 시드면 같은 순서다', () => {
    const a = shuffledExtraMenus(seeded(7));
    expect(a).toHaveLength(Object.keys(EXTRA_MENU_PROFILE).length);
    expect(a.every((m) => m.label.trim().length > 0)).toBe(true);
    expect(shuffledExtraMenus(seeded(7))).toEqual(a);
    expect(shuffledExtraMenus(seeded(8))).not.toEqual(a);
  });

  it('양식을 좋아하는 방이면 AI 가 한식만 줘도 양식 새 메뉴가 오른다(추천 표시는 false)', () => {
    const out = buildMenuBallot(
      koreanAi,
      [],
      MENU_BALLOT_SIZE,
      [{ likes: [WESTERN] }, { likes: [WESTERN] }],
      [],
      [],
      seeded(1),
    );
    const extras = out.filter((m) => isExtra(m.code));
    expect(extras.length).toBeGreaterThan(0);
    expect(extras.every((m) => m.recommended === false)).toBe(true);
    expect(extras.every((m) => kindOf(m.code) === WESTERN)).toBe(true);
    // 양식도 절반까지만
    expect(out.filter((m) => kindOf(m.code) === WESTERN).length).toBeLessThan(
      MAX_SAME_KIND + 1,
    );
  });

  it('한 명이라도 싫어하는 종류의 새 메뉴는 올리지 않는다', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const out = buildMenuBallot(
        koreanAi,
        [],
        MENU_BALLOT_SIZE,
        // 좋아하는 사람이 셋이라 점수 합(3-2)은 양수여도 한 명이 싫어하면 올리지 않는다
        [
          { likes: [WESTERN] },
          { likes: [WESTERN] },
          { likes: [WESTERN] },
          { dislikes: [WESTERN] },
        ],
        [],
        [],
        seeded(seed),
      );
      expect(out.filter((m) => isExtra(m.code))).toEqual([]);
    }
  });

  it('같은 시드면 같은 메뉴판, 시드를 넣지 않아도 6칸이다', () => {
    const tastes = [{ likes: [ASIAN] }, { likes: [WESTERN] }];
    const a = buildMenuBallot(koreanAi, [], 6, tastes, [], [], seeded(3));
    const b = buildMenuBallot(koreanAi, [], 6, tastes, [], [], seeded(3));
    expect(a).toEqual(b);
    expect(buildMenuBallot(koreanAi, [], 6, tastes)).toHaveLength(6);
  });

  it('아무도 좋아하지 않는 새 메뉴는 AI 후보·기본 메뉴를 밀어내지 않는다', () => {
    const out = buildMenuBallot([koreanAi[0]], [], 6, [], [], [], seeded(2));
    expect(out.some((m) => isExtra(m.code))).toBe(false);
    expect(out[0].label).toBe('된장찌개');
    expect(out.slice(1).every((m) => m.recommended === false)).toBe(true);
  });

  it('알레르기가 있으면 재료가 겹치거나 재료를 모르는 새 메뉴는 시드와 상관없이 올리지 않는다', () => {
    const tastes = [
      { likes: [WESTERN, ASIAN, '90010003', '90010002'] },
      { allergies: ['90020002'] }, // 유제품
      { customAllergies: ['새우'] },
    ];
    for (let seed = 1; seed <= 30; seed++) {
      const out = buildMenuBallot(
        koreanAi,
        [],
        6,
        tastes,
        [],
        [],
        seeded(seed),
      );
      expect(out).toHaveLength(MENU_BALLOT_SIZE);
      for (const m of out.filter((x) => isExtra(x.code))) {
        const p = EXTRA_MENU_PROFILE[m.code];
        expect(p.allergyKnown).toBe(true);
        expect(p.a).not.toContain('90020002');
        expect(m.label).not.toContain('새우');
      }
    }
  });

  it('제외한 메뉴·앞 메뉴판에 나온 새 메뉴는 다시 올리지 않는다', () => {
    const tastes = [{ likes: [WESTERN] }];
    const first = buildMenuBallot(koreanAi, [], 6, tastes, [], [], seeded(4));
    const shownExtras = first.filter((m) => isExtra(m.code));
    expect(shownExtras.length).toBeGreaterThan(0);
    const second = buildMenuBallot(
      koreanAi,
      first,
      6,
      tastes,
      [],
      [],
      seeded(4),
    );
    const again = second.filter((m) =>
      shownExtras.some((s) => s.code === m.code),
    );
    expect(again).toEqual([]);
  });

  it('추천 서버가 실패하면 기본 메뉴가 AI 자리를 맡고, 좋아하는 새 메뉴가 같이 오른다', () => {
    // 취향이 없으면 기본 메뉴만(종류 섞기로 한식은 절반까지)
    const plain = buildMenuBallot([], [], 6, [], [], [], seeded(5));
    expect(
      plain.every((m) => FALLBACK_MENUS.some((f) => f.code === m.code)),
    ).toBe(true);
    expect(plain.every((m) => m.recommended === false)).toBe(true);
    expect(
      plain.filter((m) => kindOf(m.code) === '90010001').length,
    ).toBeLessThanOrEqual(MAX_SAME_KIND);
    const liked = buildMenuBallot(
      [],
      [],
      6,
      [{ likes: [ASIAN] }, { likes: [ASIAN] }],
      [],
      [],
      seeded(5),
    );
    expect(liked.some((m) => kindOf(m.code) === ASIAN)).toBe(true);
  });

  it('다른 종류 후보가 있으면 한 종류는 절반까지만 먼저 올린다', () => {
    const ai = [
      ...koreanAi,
      { code: '02011029', label: '짬뽕' },
      { code: '01016011', label: '연어초밥' },
      { code: '02011023', label: '까르보나라' },
    ];
    const out = buildMenuBallot(ai, [], 6, [], [], [], seeded(6));
    expect(out.map((m) => m.label)).toEqual([
      '된장찌개',
      '갈비탕',
      '설렁탕',
      '짬뽕',
      '연어초밥',
      '까르보나라',
    ]);
    // 다른 종류가 없으면 같은 종류로 채운다
    const only = buildMenuBallot(koreanAi, [], 6, [], [], [], seeded(6));
    expect(only.map((m) => m.label)).toEqual(
      koreanAi.slice(0, 6).map((m) => m.label),
    );
  });

  it('누가 싫어하는 메뉴는 종류 섞기로 앞당기지 않는다', () => {
    const ai = [...koreanAi, { code: '02011029', label: '짬뽕' }];
    const out = buildMenuBallot(
      ai,
      [],
      6,
      [{ dislikes: ['90010002'] }], // 중식 싫어함
      [],
      [],
      seeded(6),
    );
    expect(out.map((m) => m.label)).not.toContain('짬뽕');
  });
});

describe('MenuService 메뉴판 무작위 시드', () => {
  it('random 을 같은 시드로 바꾸면 같은 메뉴판을 만든다', async () => {
    const make = async (seed: number) => {
      const store = new RoomStoreService({
        log: () => {},
        error: () => {},
        warn: () => {},
      } as never);
      store.seedFromAnnouncement('announcement:7', {
        participants: [{ userId: '1', userName: 'a' }],
        recentMenu: [],
      } as never);
      store.getRoom('announcement:7')!.tastes = new Map([
        ['1', { likes: ['90010004', '90010005'] }],
      ]);
      const svc = new MenuService(store);
      svc.random = seeded(seed);
      svc.now = () => Date.parse('2026-12-12T12:00:00+09:00');
      jest
        .spyOn(svc, 'getMenuRecommendation')
        .mockResolvedValue([{ code: '04017001', label: '된장찌개' }]);
      const state = await (
        svc as unknown as {
          createInitialState: (id: string) => Promise<{
            availableMenus: { code: string }[];
          }>;
        }
      ).createInitialState('announcement:7');
      return state.availableMenus.map((m) => m.code);
    };
    const a = await make(11);
    expect(a).toHaveLength(MENU_BALLOT_SIZE);
    expect(a.some((c) => !!EXTRA_MENU_PROFILE[c])).toBe(true);
    expect(await make(11)).toEqual(a);
  });
});

describe('아침 메뉴판(약속 시각이 한국 시각 5시~10시 전)', () => {
  const HEAVY_AI = [
    { code: '10012005', label: '양념치킨' },
    { code: '05012005', label: '족발' },
    { code: '94010001', label: '삼겹살' },
    { code: '01015018', label: '돼지국밥' },
    { code: '01016020', label: '일반김밥' },
    { code: '04017001', label: '된장찌개' },
    { code: '03011008', label: '참치죽' },
  ];

  it('아침이면 무거운 메뉴를 빼고 가벼운 메뉴로 채운다', () => {
    const out = buildMenuBallot(HEAVY_AI, [], 6, [], [], [], seeded(1), true);
    expect(out).toHaveLength(MENU_BALLOT_SIZE);
    expect(out.map((m) => m.label)).not.toContain('양념치킨');
    expect(out.some((m) => heavyForBreakfast(m.code))).toBe(false);
  });

  it('아침이 아니면 원래 순서대로 올린다', () => {
    const out = buildMenuBallot(HEAVY_AI, [], 6, [], [], [], seeded(1), false);
    expect(out[0].label).toBe('양념치킨');
  });

  it('가벼운 메뉴가 모자라면 무거운 메뉴로 채워 메뉴판이 비지 않는다', () => {
    // 모든 가벼운 메뉴를 뺀 것처럼: 무거운 메뉴만 남게 제외 목록에 나머지를 넣는다
    const lightCodes = [
      ...FALLBACK_MENUS,
      ...Object.entries(EXTRA_MENU_PROFILE).map(([code, p]) => ({
        code,
        label: p.label,
      })),
      ...HEAVY_AI,
    ].filter((m) => !heavyForBreakfast(m.code));
    const out = buildMenuBallot(
      HEAVY_AI,
      lightCodes,
      6,
      [],
      [],
      [],
      seeded(1),
      true,
    );
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((m) => heavyForBreakfast(m.code))).toBe(true);
  });

  const roomWith = (meetingAt?: string) => {
    const store = new RoomStoreService({
      log: () => {},
      error: () => {},
      warn: () => {},
    } as never);
    store.seedFromAnnouncement('announcement:9', {
      participants: [{ userId: '1', userName: 'a' }],
      recentMenu: [],
    } as never);
    if (meetingAt) store.getRoom('announcement:9')!.meetingAt = meetingAt;
    const svc = new MenuService(store);
    svc.random = seeded(3);
    jest.spyOn(svc, 'getMenuRecommendation').mockResolvedValue(HEAVY_AI);
    const build = async () =>
      (
        await (
          svc as unknown as {
            createInitialState: (id: string) => Promise<{
              availableMenus: { code: string; label: string }[];
            }>;
          }
        ).createInitialState('announcement:9')
      ).availableMenus;
    return { svc, build };
  };

  it('메뉴판은 지금이 아니라 약속 시각을 본다', async () => {
    // 지금은 밤이어도 약속이 아침 8시면 아침 메뉴판
    const morning = roomWith('2026-12-13T08:00:00+09:00');
    morning.svc.now = () => Date.parse('2026-12-12T22:00:00+09:00');
    const a = await morning.build();
    expect(a.some((m) => heavyForBreakfast(m.code))).toBe(false);

    // 지금은 아침이어도 약속이 저녁 7시면 원래대로
    const evening = roomWith('2026-12-12T19:00:00+09:00');
    evening.svc.now = () => Date.parse('2026-12-12T07:00:00+09:00');
    const b = await evening.build();
    expect(b[0].label).toBe('양념치킨');
  });

  it('Spring 이 보내는 시간대 없는 약속 시각은 한국 시각으로 읽는다', async () => {
    // Spring 은 LocalDateTime 문자열("2026-12-13T08:00")을 보낸다. 서버가 UTC 여도 아침 8시 약속이다
    const morning = roomWith('2026-12-13T08:00');
    morning.svc.now = () => Date.parse('2026-12-12T22:00:00+09:00');
    const a = await morning.build();
    expect(a.some((m) => heavyForBreakfast(m.code))).toBe(false);

    // 저녁 8시 약속은 UTC 로 잘못 읽으면 아침 5시가 되어 무거운 메뉴가 빠졌다
    const evening = roomWith('2026-12-12T20:00:00');
    evening.svc.now = () => Date.parse('2026-12-12T07:00:00+09:00');
    const b = await evening.build();
    expect(b[0].label).toBe('양념치킨');
  });

  it('약속 시각을 모르면 지금 시각으로 본다', async () => {
    const r = roomWith();
    r.svc.now = () => Date.parse('2026-12-12T07:00:00+09:00');
    const a = await r.build();
    expect(a.some((m) => heavyForBreakfast(m.code))).toBe(false);
  });
});
