import type { Socket } from 'socket.io';

/**
 * 소켓 이벤트 속도 제한(토큰 버킷).
 * 한 소켓이 채팅·투표를 끝없이 보내면 매번 방 전체에 방송된다. 사람이 누르는 속도보다 넉넉하게 잡고,
 * 넘친 이벤트는 처리하지 않는다. 보낸 사람에게는 action-rejected(rate-limited)로 알린다.
 *
 * - 소켓마다 하나, 같은 사용자(탭 여러 개)에 하나. 둘 다 남아 있어야 받는다.
 * - 채팅은 방송이라 사용자 단위로 더 낮게 둔다.
 * - pick-times·pick-dates·ready-state 는 지금 상태 전체를 매번 보낸다. 버리지 않고 마지막 값만 조금 늦게 처리한다.
 *   (시간표를 Shift+방향키로 누르고 있으면 초당 30번 가까이 온다. 준비 버튼은 화면이 먼저 바뀌므로
 *   버리면 화면은 '준비'인데 서버는 '준비 안 됨'으로 남는다)
 */
export interface BucketRule {
  /** 한 번에 보낼 수 있는 개수 */
  capacity: number;
  /** 1초에 다시 채워지는 개수 */
  perSecond: number;
}

export interface WsRateLimitConfig {
  socket: BucketRule;
  user: BucketRule;
  chat: BucketRule;
  chatEvents: readonly string[];
  latestOnlyEvents: readonly string[];
  /** 거부 안내는 소켓마다 이 간격에 한 번만 보낸다 */
  noticeIntervalMs: number;
  /** warn 로그도 소켓마다 이 간격에 한 번만 남긴다 */
  logIntervalMs: number;
  /** 이 시간 안에 버린 이벤트가 abuseMaxDropped 를 넘으면 연결을 끊는다 */
  abuseWindowMs: number;
  abuseMaxDropped: number;
  /**
   * latestOnlyEvents 가 더 새 값에 밀린 수는 따로 센다. 밀린 값은 버린 요청이 아니라 합친 것이라
   * 사람이 키를 빠르게 눌러도 생긴다. 이 수를 넘을 만큼 보내면 그때 끊는다
   */
  abuseMaxSuperseded: number;
  /** 사용자마다 새 연결(핸드셰이크)을 받는 속도. 붙었다 끊기를 반복하면 방 전체에 입장·퇴장 방송이 간다 */
  connect: BucketRule;
  /** 한 사용자가 동시에 붙어 있을 수 있는 소켓 수. 넘으면 가장 오래된 소켓을 끊는다 */
  maxSocketsPerUser: number;
}

export const WS_RATE_LIMIT: WsRateLimitConfig = {
  socket: { capacity: 20, perSecond: 10 },
  user: { capacity: 40, perSecond: 20 },
  chat: { capacity: 10, perSecond: 1 },
  chatEvents: ['chat-message'],
  latestOnlyEvents: ['pick-times', 'pick-dates', 'ready-state'],
  noticeIntervalMs: 2_000,
  logIntervalMs: 10_000,
  // 키보드 자동 반복(초당 약 30번)을 10초 눌러도 넘지 않는 값. 초당 40번 넘게 계속 보내야 넘는다
  abuseWindowMs: 10_000,
  abuseMaxDropped: 300,
  // 키를 초당 50번 10초 눌러도 500개다. 초당 300번 넘게 계속 보내야 넘는다
  abuseMaxSuperseded: 3_000,
  // 처음 10번은 바로 받고 그 뒤로는 2초에 1번. 화면은 끊기면 1초 넘게 기다렸다 다시 붙는다
  connect: { capacity: 10, perSecond: 0.5 },
  // 탭 여러 개와, 망이 바뀌어 아직 정리되지 않은 옛 연결(ping 시간 초과 전)까지 넉넉히 둔다
  maxSocketsPerUser: 5,
};

export const TOO_MANY_CONNECTIONS_MESSAGE = 'Too many connections';

/**
 * 같은 사용자 소켓이 상한을 넘어 가장 오래된 소켓을 끊기 전에 그 소켓에 보낸다.
 * 화면은 이 이벤트를 받으면 스스로 다시 붙지 않는다. 다시 붙으면 다른 탭을 끊고, 그 탭이 또 붙는 연쇄가 났다.
 */
export const CONNECTION_REPLACED_EVENT = 'connection-replaced';
export const CONNECTION_REPLACED_PAYLOAD = {
  reason: 'too-many-sockets',
  message: '다른 탭이나 기기에서 대기실을 열어 이 연결을 닫았어요.',
} as const;

export const RATE_LIMITED_MESSAGE =
  '너무 빠르게 보내고 있어요. 잠시 후 다시 시도해 주세요.';

/** 이만큼 안 쓴 사용자 버킷은 지운다(이미 가득 찬 것과 같다) */
const USER_IDLE_MS = 60_000;

export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly rule: BucketRule,
    now: number,
  ) {
    this.tokens = rule.capacity;
    this.last = now;
  }

  /** 하나를 쓸 수 있을 때까지 남은 시간(ms). 0 이면 지금 쓸 수 있다 */
  waitMs(now: number): number {
    const elapsed = Math.max(0, now - this.last);
    this.tokens = Math.min(
      this.rule.capacity,
      this.tokens + (elapsed * this.rule.perSecond) / 1000,
    );
    this.last = now;
    if (this.tokens >= 1) return 0;
    return Math.ceil(((1 - this.tokens) * 1000) / this.rule.perSecond);
  }

  take(): void {
    this.tokens -= 1;
  }
}

type Packet = unknown[];
type Next = (err?: Error) => void;

export interface RateLimitLogger {
  warn(message: string): void;
}

export class WsRateLimiter {
  private readonly users = new Map<
    string,
    { all: TokenBucket; chat: TokenBucket; seen: number }
  >();
  private lastSweep: number;
  /** 사용자마다 새 연결 버킷 */
  private readonly connects = new Map<
    string,
    { bucket: TokenBucket; seen: number; lastLog: number; unlogged: number }
  >();
  private lastConnectSweep: number;
  /** 사용자마다 지금 붙어 있는 소켓(먼저 붙은 순서) */
  private readonly open = new Map<string, Set<Socket>>();

  constructor(
    readonly config: WsRateLimitConfig = WS_RATE_LIMIT,
    // 벽시계(Date.now)는 NTP 보정으로 앞뒤로 뛸 수 있다. 앞으로 뛰면 버킷이 한 번에 찬다.
    // performance.now 는 프로세스 시작부터 늘기만 하는 시계다
    private readonly now: () => number = () => performance.now(),
  ) {
    this.lastSweep = now();
    this.lastConnectSweep = this.lastSweep;
  }

  /**
   * 새 연결을 받아도 되는지 본다. 받으면 0, 너무 빠르면 다시 시도할 수 있을 때까지 남은 시간(ms).
   * 소켓 미들웨어에서 토큰을 확인한 바로 뒤에 부른다.
   */
  admitConnect(userId: string, logger?: RateLimitLogger): number {
    const now = this.now();
    if (now - this.lastConnectSweep >= USER_IDLE_MS) {
      this.lastConnectSweep = now;
      for (const [key, c] of this.connects)
        if (now - c.seen >= USER_IDLE_MS) this.connects.delete(key);
    }
    let c = this.connects.get(userId);
    if (!c) {
      c = {
        bucket: new TokenBucket(this.config.connect, now),
        seen: now,
        lastLog: -Infinity,
        unlogged: 0,
      };
      this.connects.set(userId, c);
    }
    c.seen = now;
    const wait = c.bucket.waitMs(now);
    if (wait === 0) {
      c.bucket.take();
      return 0;
    }
    c.unlogged += 1;
    if (logger && now - c.lastLog >= this.config.logIntervalMs) {
      c.lastLog = now;
      logger.warn(
        `Rejected ${c.unlogged} connection(s) from user ${userId}: too fast`,
      );
      c.unlogged = 0;
    }
    return wait;
  }

  /**
   * 붙은 소켓을 사용자별로 센다. 상한을 넘으면 가장 오래된 소켓을 끊는다.
   * 새 연결을 거절하지 않는 까닭: 망이 바뀌면 옛 연결은 ping 시간 초과(최대 약 45초)까지 남는다.
   * 지금 쓰는 화면은 언제나 가장 새 연결이다.
   */
  trackConnection(
    socket: Socket,
    userId: string,
    logger?: RateLimitLogger,
  ): void {
    let set = this.open.get(userId);
    if (!set) {
      set = new Set();
      this.open.set(userId, set);
    }
    set.add(socket);
    socket.on('disconnect', () => {
      const s = this.open.get(userId);
      if (!s) return;
      s.delete(socket);
      if (s.size === 0) this.open.delete(userId);
    });
    while (set.size > this.config.maxSocketsPerUser) {
      const oldest = set.values().next().value as Socket;
      // disconnect 리스너가 안 불리는 대역에서도 멈추도록 먼저 뺀다
      set.delete(oldest);
      logger?.warn(
        `Disconnecting ${oldest.id} (user ${userId}): over ${this.config.maxSocketsPerUser} sockets`,
      );
      // 끊기 전에 까닭을 알린다. 같은 연결로 순서대로 가므로 disconnect 보다 먼저 닿는다(session-revoked 와 같은 방식)
      oldest.emit(CONNECTION_REPLACED_EVENT, CONNECTION_REPLACED_PAYLOAD);
      oldest.disconnect(true);
    }
  }

  /** 지금 붙어 있는 이 사용자의 소켓 수(시험용) */
  openSockets(userId: string): number {
    return this.open.get(userId)?.size ?? 0;
  }

  /** 지금 기억하는 사용자 수(시험용) */
  get trackedUsers(): number {
    return this.users.size;
  }

  /**
   * 연결된 소켓에 속도 제한을 건다(socket.use). 연결 직후 한 번 부른다.
   * stage 는 거부 안내에 넣을 현재 단계를 돌려준다.
   */
  attach(
    socket: Socket,
    stage: () => string | undefined,
    logger: RateLimitLogger,
  ): void {
    const cfg = this.config;
    const own = new TokenBucket(cfg.socket, this.now());
    const data = socket.data as { userId?: string } | undefined;
    const userKey = data?.userId ?? `sid:${socket.id}`;
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    let windowStart = this.now();
    let windowDropped = 0;
    let windowSuperseded = 0;
    let lastNotice = -Infinity;
    let lastLog = -Infinity;
    let unlogged = 0;
    let closed = false;

    socket.on('disconnect', () => {
      closed = true;
      for (const t of pending.values()) clearTimeout(t);
      pending.clear();
    });

    const resetWindow = (now: number) => {
      if (now - windowStart >= cfg.abuseWindowMs) {
        windowStart = now;
        windowDropped = 0;
        windowSuperseded = 0;
      }
    };

    const disconnectFor = (count: number, what: string) => {
      if (closed) return;
      closed = true;
      logger.warn(
        `Disconnecting ${socket.id} (user ${userKey}): ${count} events ${what} in ${cfg.abuseWindowMs}ms`,
      );
      socket.disconnect(true);
    };

    /** 더 새 값에 밀린 이벤트. 로그는 남기지 않고 따로 센다 */
    const countSuperseded = (now: number) => {
      resetWindow(now);
      windowSuperseded += 1;
      if (windowSuperseded > cfg.abuseMaxSuperseded)
        disconnectFor(windowSuperseded, 'superseded');
    };

    const countDrop = (now: number, event: string) => {
      resetWindow(now);
      windowDropped += 1;
      unlogged += 1;
      if (now - lastLog >= cfg.logIntervalMs) {
        lastLog = now;
        logger.warn(
          `Rate limited ${unlogged} event(s) from ${socket.id} (user ${userKey}, last ${event})`,
        );
        unlogged = 0;
      }
      if (windowDropped > cfg.abuseMaxDropped)
        disconnectFor(windowDropped, 'dropped');
    };

    /** 받을 수 있으면 토큰을 쓰고 0, 아니면 기다릴 시간 */
    const tryTake = (event: string): number => {
      const now = this.now();
      const buckets = [own, ...this.userBuckets(userKey, event, now)];
      const wait = Math.max(...buckets.map((b) => b.waitMs(now)));
      if (wait === 0) for (const b of buckets) b.take();
      return wait;
    };

    const later = (event: string, next: Next, wait: number) => {
      pending.set(
        event,
        setTimeout(() => {
          pending.delete(event);
          if (closed) return;
          const again = tryTake(event);
          if (again === 0) next();
          else later(event, next, again);
        }, wait),
      );
    };

    socket.use((packet: Packet, next: Next) => {
      const event = String(packet[0]);
      if (cfg.latestOnlyEvents.includes(event)) {
        const prev = pending.get(event);
        if (prev) {
          // 더 새 값이 왔다. 기다리던 값은 처리하지 않는다
          clearTimeout(prev);
          pending.delete(event);
          countSuperseded(this.now());
          if (closed) return;
        }
        const wait = tryTake(event);
        if (wait === 0) return next();
        return later(event, next, wait);
      }
      if (tryTake(event) === 0) return next();
      // next 를 부르지 않으면 socket.io 는 이 이벤트를 버린다(next(err) 는 서버 error 이벤트가 된다)
      const now = this.now();
      if (now - lastNotice >= cfg.noticeIntervalMs) {
        lastNotice = now;
        socket.emit('action-rejected', {
          reason: 'rate-limited',
          event,
          stage: stage(),
          message: RATE_LIMITED_MESSAGE,
        });
      }
      // 콜백(ack)을 넘긴 요청은 버렸다고 바로 알려 준다. 화면이 기다리지 않고 잠시 뒤 다시 보낸다
      const ack = packet[packet.length - 1];
      if (typeof ack === 'function')
        (ack as (r: unknown) => void)({
          ok: false,
          reason: 'rate-limited',
          message: RATE_LIMITED_MESSAGE,
        });
      countDrop(now, event);
    });
  }

  private userBuckets(
    userKey: string,
    event: string,
    now: number,
  ): TokenBucket[] {
    if (now - this.lastSweep >= USER_IDLE_MS) {
      this.lastSweep = now;
      for (const [key, u] of this.users)
        if (now - u.seen >= USER_IDLE_MS) this.users.delete(key);
    }
    let u = this.users.get(userKey);
    if (!u) {
      u = {
        all: new TokenBucket(this.config.user, now),
        chat: new TokenBucket(this.config.chat, now),
        seen: now,
      };
      this.users.set(userKey, u);
    }
    u.seen = now;
    return this.config.chatEvents.includes(event) ? [u.all, u.chat] : [u.all];
  }
}
