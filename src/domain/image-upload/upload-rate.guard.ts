import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import Redis from 'ioredis';
import type { Response } from 'express';
import type { AuthedRequest } from './http-jwt.guard';

/**
 * 업로드 서명 횟수 제한.
 * 서명 하나로 10MB 를 S3 에 올릴 수 있고, 글에 쓰이지 않은 파일은 지우는 곳이 없다.
 * 토큰 하나로 끝없이 받으면 저장·전송 비용이 쌓인다. 사용자마다 1시간·하루 횟수를 센다.
 *
 * - 서버를 다시 띄워도 이어 세도록 Redis(INCR + EXPIRE)에 둔다. 창은 고정 창이다.
 * - Redis 가 없거나 응답하지 않으면 막지 않는다. 사진 올리기가 Redis 때문에 멈추면 안 된다.
 */
export interface UploadRateRule {
  perHour: number;
  perDay: number;
}

export const UPLOAD_RATE: UploadRateRule = { perHour: 30, perDay: 100 };

export const UPLOAD_RATE_MESSAGE =
  '사진을 너무 자주 올리고 있어요. 잠시 후 다시 시도해 주세요.';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** 하루는 한국 시간 0시에 바뀐다 */
const KST_OFFSET_MS = 9 * HOUR_MS;

/** 이번 요청을 받으면 0, 넘었으면 창이 끝날 때까지 남은 초 */
export interface UploadRateCounter {
  hit(userId: string, now?: number): Promise<number>;
}

export class RedisUploadRateCounter
  implements UploadRateCounter, OnModuleDestroy
{
  private readonly logger = new Logger(RedisUploadRateCounter.name);
  private readonly redis: Redis;
  private lastWarn = 0;
  private connecting?: Promise<void>;

  constructor(
    url: string,
    private readonly keyPrefix: string,
    private readonly rule: UploadRateRule = UPLOAD_RATE,
  ) {
    this.redis = new Redis(url, {
      lazyConnect: true,
      connectTimeout: 1000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      commandTimeout: 1000,
      retryStrategy: (times) => Math.min(times * 200, 2000),
    });
    this.redis.on('error', (e: Error) => this.warn(`redis: ${e.message}`));
  }

  private warn(msg: string) {
    const now = Date.now();
    if (now - this.lastWarn < 10_000) return;
    this.lastWarn = now;
    this.logger.warn(msg);
  }

  async hit(userId: string, now = Date.now()): Promise<number> {
    const hour = Math.floor(now / HOUR_MS);
    const day = Math.floor((now + KST_OFFSET_MS) / DAY_MS);
    const hKey = `${this.keyPrefix}${userId}:h:${hour}`;
    const dKey = `${this.keyPrefix}${userId}:d:${day}`;
    try {
      if (this.redis.status === 'wait')
        this.connecting ??= this.redis.connect().finally(() => {
          this.connecting = undefined;
        });
      if (this.connecting) await this.connecting;
      const res = await this.redis
        .multi()
        .incr(hKey)
        .expire(hKey, 3600)
        .incr(dKey)
        .expire(dKey, 86400)
        .exec();
      const hCount = Number(res?.[0]?.[1]);
      const dCount = Number(res?.[2]?.[1]);
      if (dCount > this.rule.perDay)
        return Math.ceil(((day + 1) * DAY_MS - KST_OFFSET_MS - now) / 1000);
      if (hCount > this.rule.perHour)
        return Math.ceil(((hour + 1) * HOUR_MS - now) / 1000);
      return 0;
    } catch (e) {
      this.warn(
        `upload rate check skipped: ${e instanceof Error ? e.message : String(e)}`,
      );
      return 0;
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}

/** REDIS_URL 이 없으면 세지 않는다 */
export class NoopUploadRateCounter implements UploadRateCounter {
  hit(): Promise<number> {
    return Promise.resolve(0);
  }
}

export const UPLOAD_RATE_COUNTER = Symbol('UPLOAD_RATE_COUNTER');

export function createUploadRateCounter(
  env: NodeJS.ProcessEnv = process.env,
): UploadRateCounter {
  const url = env.REDIS_URL?.trim();
  if (!url) return new NoopUploadRateCounter();
  return new RedisUploadRateCounter(
    url,
    env.UPLOAD_RATE_PREFIX ?? 'babmukdang:socket:presign:',
  );
}

/** HttpJwtGuard 뒤에 건다(사용자 id 는 토큰 sub) */
@Injectable()
export class UploadRateGuard implements CanActivate {
  constructor(
    @Inject(UPLOAD_RATE_COUNTER) private readonly counter: UploadRateCounter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<AuthedRequest>();
    if (!req.authUserId) return true;
    const retryAfter = await this.counter.hit(req.authUserId);
    if (retryAfter <= 0) return true;
    http.getResponse<Response>().setHeader('Retry-After', String(retryAfter));
    throw new HttpException(UPLOAD_RATE_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
  }
}
