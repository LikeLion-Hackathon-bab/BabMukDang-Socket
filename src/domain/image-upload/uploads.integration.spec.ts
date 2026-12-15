/** 보안 리뷰 S3: 업로드 서명 URL 은 로그인 사용자만, 자기 id 경로로, 이미지·크기 제한 안에서 */
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { bootApp, QA_ENV, token } from 'src/domain/room/integration/harness';
import { MAX_UPLOAD_BYTES } from './dto/presign.dto';
import { UPLOAD_RATE_COUNTER, UPLOAD_RATE_MESSAGE } from './upload-rate.guard';

jest.setTimeout(30_000);

describe('업로드 서명 발급', () => {
  let app: INestApplication;
  let port: number;
  const counts = new Map<string, number>();
  beforeAll(async () => {
    Object.assign(process.env, {
      AWS_REGION: 'ap-northeast-2',
      AWS_ACCESS_KEY_ID: 'AKIAQAFIXTURE0000000',
      AWS_SECRET_ACCESS_KEY: 'qa-fixture-secret',
      S3_ARTICLE_BUCKET: 'qa-article',
      S3_PROFILE_BUCKET: 'qa-profile',
    });
    ({ app, port } = await bootApp(0, (b) =>
      // Redis 대신 메모리로 센다. 사용자마다 5번까지
      b.overrideProvider(UPLOAD_RATE_COUNTER).useValue({
        hit: (id: string) => {
          counts.set(id, (counts.get(id) ?? 0) + 1);
          return Promise.resolve(counts.get(id)! > 5 ? 60 : 0);
        },
      }),
    ));
  });
  afterAll(async () => {
    await app.close();
  });

  const presign = (path: string, body: unknown, auth?: string) =>
    fetch(`http://127.0.0.1:${port}/uploads/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(auth ? { Authorization: auth } : {}),
      },
      body: JSON.stringify(body),
    });

  it('토큰이 없거나 틀리면 401', async () => {
    const body = { contentType: 'image/png', size: 100 };
    expect((await presign('presign-article', body)).status).toBe(401);
    expect((await presign('presign-profile', body, 'Bearer nope')).status).toBe(
      401,
    );
    // 리프레시 토큰·만료 없는 토큰도 401 (재리뷰 R2-4)
    const jwt = new JwtService({ secret: QA_ENV.JWT_SECRET });
    const refresh = jwt.sign(
      { sub: '42', typ: 'refresh' },
      { expiresIn: '1h' },
    );
    const noExp = jwt.sign({ sub: '42' });
    expect(
      (await presign('presign-article', body, `Bearer ${refresh}`)).status,
    ).toBe(401);
    expect(
      (await presign('presign-article', body, `Bearer ${noExp}`)).status,
    ).toBe(401);
  });

  it('사용자 id 는 토큰 sub 에서 꺼내고 본문 userId 는 무시한다. 형식·크기가 서명에 들어간다', async () => {
    const res = await presign(
      'presign-article',
      { userId: '999', contentType: 'image/png', size: 1234 },
      `Bearer ${token('42')}`,
    );
    expect(res.status).toBe(201);
    const { key, putUrl } = (await res.json()) as {
      key: string;
      putUrl: string;
    };
    expect(key).toMatch(/^articles\/42\//);
    expect(new URL(putUrl).searchParams.get('X-Amz-SignedHeaders')).toBe(
      'content-length;content-type;host',
    );
    // 빈 본문 체크섬이 붙으면 실제 파일 PUT 이 거부될 수 있다(재리뷰 조건 2)
    const params = Array.from(new URL(putUrl).searchParams.keys()).map((k) =>
      k.toLowerCase(),
    );
    expect(params.filter((k) => k.startsWith('x-amz-checksum'))).toEqual([]);
    expect(params).not.toContain('x-amz-sdk-checksum-algorithm');
  });

  it('사장님 서류는 owner-docs/ 키와 올리기 주소만 주고 CDN 주소는 주지 않는다(#318)', async () => {
    expect(
      (
        await presign('presign-owner-doc', {
          contentType: 'image/jpeg',
          size: 1234,
        })
      ).status,
    ).toBe(401);
    const res = await presign(
      'presign-owner-doc',
      { contentType: 'image/jpeg', size: 1234 },
      `Bearer ${token('43')}`,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, string>;
    expect(Object.keys(body).sort()).toEqual(['key', 'putUrl']);
    expect(body.key).toMatch(/^owner-docs\/43\/\d{4}-\d{2}-\d{2}\/.+\.jpg$/);
    expect(new URL(body.putUrl).pathname).toContain('/owner-docs/43/');
  });

  it('이미지가 아니거나 크기가 없거나 10MB 를 넘으면 400', async () => {
    const auth = `Bearer ${token('42')}`;
    expect(
      (
        await presign(
          'presign-profile',
          { contentType: 'text/html', size: 10 },
          auth,
        )
      ).status,
    ).toBe(400);
    expect(
      (await presign('presign-profile', { contentType: 'image/png' }, auth))
        .status,
    ).toBe(400);
    expect(
      (
        await presign(
          'presign-profile',
          { contentType: 'image/png', size: MAX_UPLOAD_BYTES + 1 },
          auth,
        )
      ).status,
    ).toBe(400);
  });
  it('사용자마다 횟수를 넘으면 429 와 안내 문장, 다른 사용자는 그대로 받는다', async () => {
    const body = { contentType: 'image/png', size: 100 };
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++)
      statuses.push(
        (await presign('presign-profile', body, `Bearer ${token('77')}`))
          .status,
      );
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    const res = await presign('presign-article', body, `Bearer ${token('77')}`);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(((await res.json()) as { message: string }).message).toBe(
      UPLOAD_RATE_MESSAGE,
    );
    expect(
      (await presign('presign-article', body, `Bearer ${token('78')}`)).status,
    ).toBe(201);
  });
});
