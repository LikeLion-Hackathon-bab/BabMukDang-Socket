import { appLoggerOptions, createAppLogger, logLevelsFrom } from './app-logger';

describe('앱 로거 설정', () => {
  it('운영은 JSON, 그 밖은 글자 모양이 기본이다', () => {
    expect(appLoggerOptions({ NODE_ENV: 'production' }).json).toBe(true);
    expect(appLoggerOptions({ NODE_ENV: 'development' }).json).toBe(false);
    expect(appLoggerOptions({}).json).toBe(false);
  });

  it('LOG_FORMAT 이 있으면 그것을 따른다', () => {
    expect(
      appLoggerOptions({ NODE_ENV: 'production', LOG_FORMAT: 'text' }).json,
    ).toBe(false);
    expect(appLoggerOptions({ LOG_FORMAT: 'JSON' }).json).toBe(true);
  });

  it('LOG_LEVEL 단계와 그보다 중요한 단계를 찍는다', () => {
    expect(logLevelsFrom(undefined)).toEqual(['fatal', 'error', 'warn', 'log']);
    expect(logLevelsFrom('warn')).toEqual(['fatal', 'error', 'warn']);
    expect(logLevelsFrom(' DEBUG ')).toEqual([
      'fatal',
      'error',
      'warn',
      'log',
      'debug',
    ]);
    // 오타는 기본값(log)으로 둔다. 운영 로그가 갑자기 사라지지 않게 하려는 것이다
    expect(logLevelsFrom('warning')).toEqual(['fatal', 'error', 'warn', 'log']);
  });

  it('JSON 모양이면 한 줄에 한 건을 찍고 토큰 값을 가린다', () => {
    const write = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      const logger = createAppLogger({ LOG_FORMAT: 'json' });
      logger.log({ userId: 'u1', token: 'abc.def' }, 'Bootstrap');
      const line = String(write.mock.calls[0][0]);
      expect(line.trim().split('\n')).toHaveLength(1);
      const row = JSON.parse(line) as Record<string, unknown>;
      expect(row.level).toBe('log');
      expect(row.context).toBe('Bootstrap');
      expect(JSON.stringify(row)).not.toContain('abc.def');
    } finally {
      write.mockRestore();
    }
  });

  it('debug 는 LOG_LEVEL=debug 일 때만 찍는다', () => {
    const write = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      createAppLogger({ LOG_FORMAT: 'json' }).debug('숨김');
      expect(write).not.toHaveBeenCalled();
      createAppLogger({ LOG_FORMAT: 'json', LOG_LEVEL: 'debug' }).debug('보임');
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }
  });
});
