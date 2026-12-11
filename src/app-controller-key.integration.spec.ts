/**
 * Spring 전용 방 준비·나가기 경로 4개가 모두 X-Room-Key 를 요구하는지 HTTP 로 확인한다.
 * 나가기(공고) 키 검사는 room-leave 시험에 있다. 방 준비 2개와 초대 나가기는 키 없는 요청을 시험한 곳이 없었다.
 */
import type { INestApplication } from '@nestjs/common';
import { bootApp, QA_ENV, token } from 'src/domain/room/integration/harness';

jest.setTimeout(30_000);

describe('Spring 전용 방 경로의 키 검사', () => {
  let app: INestApplication;
  let port: number;
  beforeAll(async () => {
    ({ app, port } = await bootApp(0));
  });
  afterAll(async () => {
    await app.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    fetch(`http://127.0.0.1:${port}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  const routes: [string, unknown][] = [
    ['api/announcement/9101', { participants: [] }],
    ['api/invitation/9102', { participants: [] }],
    ['api/announcement/9101/leave', { userId: 1 }],
    ['api/invitation/9102/leave', { userId: 1 }],
  ];

  it.each(routes)('%s: 키가 없거나 틀리면 403', async (path, body) => {
    expect((await post(path, body, {})).status).toBe(403);
    expect((await post(path, body, { 'X-Room-Key': 'wrong' })).status).toBe(
      403,
    );
  });

  it.each(routes)(
    '%s: 회원 토큰으로는 부를 수 없다(403)',
    async (path, body) => {
      const res = await post(path, body, {
        Authorization: `Bearer ${token('1')}`,
      });
      expect(res.status).toBe(403);
    },
  );

  it('키가 맞으면 본문 검사까지 간다(빈 본문은 400, 403 아님)', async () => {
    const res = await post(
      'api/invitation/9102/leave',
      {},
      {
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      },
    );
    expect(res.status).toBe(400);
  });
});
