import { HttpException, type ExecutionContext } from '@nestjs/common';
import {
  createUploadRateCounter,
  NoopUploadRateCounter,
  RedisUploadRateCounter,
  UPLOAD_RATE_MESSAGE,
  UploadRateGuard,
  type UploadRateCounter,
} from './upload-rate.guard';

const ctx = (authUserId: string | undefined) => {
  const setHeader = jest.fn();
  const context = {
    switchToHttp: () => ({
      getRequest: () => ({ authUserId }),
      getResponse: () => ({ setHeader }),
    }),
  } as unknown as ExecutionContext;
  return { context, setHeader };
};

describe('UploadRateGuard', () => {
  it('넘으면 429 와 Retry-After, 아니면 통과', async () => {
    const counter: UploadRateCounter = {
      hit: jest.fn((id: string) => Promise.resolve(id === 'over' ? 120 : 0)),
    };
    const guard = new UploadRateGuard(counter);
    await expect(guard.canActivate(ctx('ok').context)).resolves.toBe(true);
    const { context, setHeader } = ctx('over');
    const err = await guard.canActivate(context).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect((err as HttpException).message).toBe(UPLOAD_RATE_MESSAGE);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '120');
  });

  it('REDIS_URL 이 없으면 세지 않는다', async () => {
    const c = createUploadRateCounter({});
    expect(c).toBeInstanceOf(NoopUploadRateCounter);
    for (let i = 0; i < 200; i++) expect(await c.hit('1')).toBe(0);
  });

  it('Redis 가 응답하지 않으면 막지 않는다', async () => {
    const c = new RedisUploadRateCounter('redis://127.0.0.1:1', 'qa:presign:');
    const t = Date.now();
    expect(await c.hit('1')).toBe(0);
    expect(Date.now() - t).toBeLessThan(3000);
    await c.onModuleDestroy();
  });
});

// 실제 Redis 가 있을 때만(CI 는 REDIS_TEST_URL 을 준다)
const redisUrl = process.env.REDIS_TEST_URL;
(redisUrl ? describe : describe.skip)('RedisUploadRateCounter', () => {
  const prefix = `qa:presign:${process.pid}:${Date.now()}:`;
  let c: RedisUploadRateCounter;
  beforeAll(() => {
    c = new RedisUploadRateCounter(redisUrl!, prefix, {
      perHour: 30,
      perDay: 100,
    });
  });
  afterAll(() => c.onModuleDestroy());

  // 한국 시간 오늘 자정 직후로 고정한다. 정시 기준이면 시간 창이 시험 중에 바뀌지 않고,
  // 하루 시험이 5시간을 쓰는 동안 한국 시간 자정을 넘지 않는다(넘으면 하루 수가 0부터 다시 셈).
  const KST = 9 * 3_600_000;
  const base =
    Math.floor((Date.now() + KST) / 86_400_000) * 86_400_000 - KST + 1000;

  it('1시간에 30번까지 받고 31번째는 정시까지 남은 초를 준다. 다른 사용자는 따로 센다', async () => {
    for (let i = 0; i < 30; i++) expect(await c.hit('a', base)).toBe(0);
    expect(await c.hit('a', base)).toBe(3599);
    expect(await c.hit('b', base)).toBe(0);
    // 다음 시간에는 다시 받는다
    expect(await c.hit('a', base + 3_600_000)).toBe(0);
  });

  it('하루 100번을 넘으면 한국 시간 자정까지 막는다', async () => {
    let hour = base;
    let ok = 0;
    while (ok < 100) {
      for (let i = 0; i < 30 && ok < 100; i++) {
        expect(await c.hit('d', hour)).toBe(0);
        ok++;
      }
      hour += 3_600_000;
    }
    const wait = await c.hit('d', hour);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(86_400);
  });
});
