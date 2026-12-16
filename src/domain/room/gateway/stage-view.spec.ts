import { durationLabel } from './stage-view';

describe('durationLabel', () => {
  it('1분이 안 되면 초만 적는다', () => {
    expect(durationLabel(30_000)).toBe('30초');
    expect(durationLabel(0)).toBe('0초');
  });

  it('딱 떨어지는 분은 분만 적는다', () => {
    expect(durationLabel(60_000)).toBe('1분');
    expect(durationLabel(180_000)).toBe('3분');
  });

  it('분과 초를 같이 적는다', () => {
    expect(durationLabel(90_000)).toBe('1분 30초');
  });

  it('밀리초는 가까운 초로 반올림한다', () => {
    expect(durationLabel(29_600)).toBe('30초');
    expect(durationLabel(59_500)).toBe('1분');
    expect(durationLabel(89_400)).toBe('1분 29초');
  });
});
