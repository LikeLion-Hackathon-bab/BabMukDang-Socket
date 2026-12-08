import {
  ConsoleLogger,
  type ConsoleLoggerOptions,
  type LogLevel,
} from '@nestjs/common';

/** 낮은 번호일수록 중요하다. LOG_LEVEL 로 고른 단계와 그보다 중요한 단계를 모두 찍는다 */
const LEVELS: LogLevel[] = [
  'fatal',
  'error',
  'warn',
  'log',
  'debug',
  'verbose',
];

/** 로그에 객체를 넘겨도 값을 가리는 키(문자열 메시지 안의 글자는 가리지 않는다) */
const REDACT_KEYS = [
  'authorization',
  'token',
  'accessToken',
  'refreshToken',
  'password',
  'roomKey',
  'secret',
];

type Env = Record<string, string | undefined>;

/**
 * LOG_LEVEL: fatal | error | warn | log(기본) | debug | verbose. 모르는 값이면 log.
 */
export function logLevelsFrom(value: string | undefined): LogLevel[] {
  const at = LEVELS.indexOf((value ?? '').trim().toLowerCase() as LogLevel);
  return LEVELS.slice(0, (at < 0 ? LEVELS.indexOf('log') : at) + 1);
}

/**
 * LOG_FORMAT: json | text. 비어 있으면 운영(NODE_ENV=production)은 json, 그 밖은 text.
 * json 은 한 줄에 한 건(level·timestamp·context·message)이라 docker logs 를 jq 로 거르거나
 * 로그 수집기로 보낼 때 줄이 갈라지지 않는다. text 는 개발할 때 읽기 쉬운 Nest 기본 모양이다.
 */
export function appLoggerOptions(env: Env = process.env): ConsoleLoggerOptions {
  const format = (env.LOG_FORMAT ?? '').trim().toLowerCase();
  const json =
    format === 'json' ||
    (format !== 'text' && env.NODE_ENV?.trim() === 'production');
  return {
    json,
    logLevels: logLevelsFrom(env.LOG_LEVEL),
    redact: REDACT_KEYS,
  };
}

export function createAppLogger(env: Env = process.env): ConsoleLogger {
  return new ConsoleLogger(appLoggerOptions(env));
}
