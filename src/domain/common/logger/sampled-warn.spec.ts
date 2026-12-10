import { SampledWarn } from './sampled-warn';

describe('SampledWarn', () => {
  it('간격 안에서는 한 줄만 남기고, 다음 줄에 그동안의 수를 적는다', () => {
    let now = 0;
    const logger = { warn: jest.fn() };
    const s = new SampledWarn(
      (n) => `x ${n}`,
      10_000,
      () => now,
    );
    for (let i = 0; i < 20; i++) s.hit(logger);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenLastCalledWith('x 1');
    now = 10_000;
    s.hit(logger);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith('x 20');
  });
});
