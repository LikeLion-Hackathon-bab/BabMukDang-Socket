import {
  CHAT_TEXT_MAX,
  parseChatText,
  parseReady,
  parseStringList,
} from './ws-payload';

describe('ws-payload', () => {
  it('채팅: 문자열만 받고 앞뒤 공백을 지운다', () => {
    expect(parseChatText({ text: '  안녕  ' })).toEqual({
      ok: true,
      text: '안녕',
    });
    for (const bad of [undefined, null, {}, { text: 1 }, { text: { a: 1 } }])
      expect(parseChatText(bad).ok).toBe(false);
    expect(parseChatText({ text: '   ' }).ok).toBe(false);
  });

  it(`채팅: ${CHAT_TEXT_MAX}자까지 받는다`, () => {
    expect(parseChatText({ text: 'a'.repeat(CHAT_TEXT_MAX) }).ok).toBe(true);
    expect(parseChatText({ text: 'a'.repeat(CHAT_TEXT_MAX + 1) }).ok).toBe(
      false,
    );
  });

  it('준비: 불리언만 받는다', () => {
    expect(parseReady({ isReady: true })).toBe(true);
    expect(parseReady({ isReady: false })).toBe(false);
    for (const bad of [
      undefined,
      null,
      {},
      { isReady: 'false' },
      { isReady: 1 },
    ])
      expect(parseReady(bad)).toBeUndefined();
  });

  it('날짜·시간: 문자열 배열만, 개수와 길이 제한', () => {
    expect(parseStringList({ dates: ['2026-12-02'] }, 'dates', 2)).toEqual([
      '2026-12-02',
    ]);
    expect(parseStringList({ dates: [] }, 'dates', 2)).toEqual([]);
    expect(parseStringList({ times: ['12:00–13:00'] }, 'times', 2)).toEqual([
      '12:00–13:00',
    ]);
    for (const bad of [
      undefined,
      {},
      { dates: '2026-12-02' },
      { dates: [1] },
      { dates: [''] },
      { dates: ['x'.repeat(33)] },
      { dates: ['a', 'b', 'c'] },
    ])
      expect(parseStringList(bad, 'dates', 2)).toBeUndefined();
  });
});
