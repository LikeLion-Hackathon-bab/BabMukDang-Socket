/**
 * 탈퇴 회원 사진 일괄 삭제(DELETE /api/members/:memberId/uploads)를 HTTP 로 확인한다.
 * 지우는 API 인데 지금까지는 S3Service 단위 시험(s3.delete-member.spec)만 있었다.
 * 키 검사(RoomKeyGuard)·id 검사·응답 모양을 실제 Nest 앱으로 본다. S3 는 시험 대역이다.
 */
import type { INestApplication } from '@nestjs/common';
import { bootApp, QA_ENV, token } from 'src/domain/room/integration/harness';
import { S3Service } from './service/s3.service';

jest.setTimeout(30_000);

describe('DELETE /api/members/:memberId/uploads', () => {
  let app: INestApplication;
  let port: number;
  const deleted: string[] = [];
  beforeAll(async () => {
    ({ app, port } = await bootApp(0, (b) =>
      b.overrideProvider(S3Service).useValue({
        deleteMemberUploads: (memberId: string) => {
          deleted.push(memberId);
          return Promise.resolve(3);
        },
        deleteMemberUpload: (memberId: string, key: string) => {
          deleted.push(`${memberId}:${key}`);
          return Promise.resolve();
        },
        createOwnerDocViewUrl: (memberId: string, key: string) =>
          Promise.resolve(`https://s3.test/${key}?signed=${memberId}`),
      }),
    ));
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    deleted.length = 0;
  });

  const del = (memberId: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/api/members/${memberId}/uploads`, {
      method: 'DELETE',
      headers,
    });

  it('키가 없거나 틀리면 403 이고 아무것도 지우지 않는다', async () => {
    expect((await del('42')).status).toBe(403);
    expect((await del('42', { 'X-Room-Key': 'wrong' })).status).toBe(403);
    expect((await del('42', { 'X-Room-Key': '' })).status).toBe(403);
    expect(deleted).toEqual([]);
  });

  it('회원 토큰(Authorization)으로는 지울 수 없다', async () => {
    const res = await del('42', { Authorization: `Bearer ${token('42')}` });
    expect(res.status).toBe(403);
    expect(deleted).toEqual([]);
  });

  it.each(['0', '-1', 'abc', '1e3', '42..', '01', '12345678901234567890'])(
    '회원 id 가 양의 정수가 아니면(%s) 400 이고 지우지 않는다',
    async (id) => {
      const res = await del(encodeURIComponent(id), {
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      });
      expect(res.status).toBe(400);
      expect(deleted).toEqual([]);
    },
  );

  it('키가 맞으면 그 회원 것만 지우고 지운 개수를 준다', async () => {
    const res = await del('42', { 'X-Room-Key': QA_ENV.ROOM_RESULT_KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 3 });
    expect(deleted).toEqual(['42']);
  });

  it('GET·POST 같은 다른 방식은 받지 않는다(404)', async () => {
    for (const method of ['GET', 'POST'])
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/api/members/42/uploads`, {
            method,
            headers: { 'X-Room-Key': QA_ENV.ROOM_RESULT_KEY },
          })
        ).status,
      ).toBe(404);
    expect(deleted).toEqual([]);
  });

  describe('DELETE /api/members/:memberId/uploads/one (한 장)', () => {
    const KEY =
      'articles/42/2026-12-13/0f8fad5b-d9cb-469f-a165-70867728950e.jpg';
    const delOne = (
      memberId: string,
      key: string | null,
      headers: Record<string, string> = {},
    ) =>
      fetch(
        `http://127.0.0.1:${port}/api/members/${memberId}/uploads/one` +
          (key === null ? '' : `?key=${encodeURIComponent(key)}`),
        { method: 'DELETE', headers },
      );

    it('키가 없거나 회원 토큰이면 403', async () => {
      expect((await delOne('42', KEY)).status).toBe(403);
      expect(
        (
          await delOne('42', KEY, {
            Authorization: `Bearer ${token('42')}`,
          })
        ).status,
      ).toBe(403);
      expect(deleted).toEqual([]);
    });

    it('그 회원 폴더의 키면 204 로 한 장 지운다', async () => {
      const res = await delOne('42', KEY, {
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      });
      expect(res.status).toBe(204);
      expect(deleted).toEqual([`42:${KEY}`]);
    });

    it.each([
      ['다른 회원 폴더', KEY.replace('articles/42/', 'articles/43/')],
      ['경로 조작', 'articles/42/../43/2026-12-13/a.jpg'],
      ['키 없음', null],
    ])('%s 이면 400 이고 지우지 않는다', async (_n, key) => {
      const res = await delOne('42', key, {
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      });
      expect(res.status).toBe(400);
      expect(deleted).toEqual([]);
    });
  });
  describe('GET /api/members/:memberId/uploads/owner-doc-url (등록증 보기, #318)', () => {
    const DOC =
      'owner-docs/42/2026-12-16/0f8fad5b-d9cb-469f-a165-70867728950e.jpg';
    const view = (
      memberId: string,
      key: string,
      headers: Record<string, string> = {},
    ) =>
      fetch(
        `http://127.0.0.1:${port}/api/members/${memberId}/uploads/owner-doc-url?key=${encodeURIComponent(key)}`,
        { headers },
      );

    it('키가 없거나 회원 토큰이면 403', async () => {
      expect((await view('42', DOC)).status).toBe(403);
      expect(
        (await view('42', DOC, { Authorization: `Bearer ${token('42')}` }))
          .status,
      ).toBe(403);
    });

    it('그 회원 서류 키면 5분짜리 서명 주소를 준다', async () => {
      const res = await view('42', DOC, {
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        url: `https://s3.test/${DOC}?signed=42`,
        expiresIn: 300,
      });
    });

    it.each([
      ['다른 회원', DOC.replace('owner-docs/42/', 'owner-docs/43/')],
      ['글 사진', DOC.replace('owner-docs/', 'articles/')],
      ['경로 조작', 'owner-docs/42/../43/2026-12-16/a.jpg'],
    ])('%s 키면 400', async (_n, key) => {
      const res = await view('42', key, {
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      });
      expect(res.status).toBe(400);
    });

    it('서류 키 한 장 지우기도 받는다', async () => {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/members/42/uploads/one?key=${encodeURIComponent(DOC)}`,
        {
          method: 'DELETE',
          headers: { 'X-Room-Key': QA_ENV.ROOM_RESULT_KEY },
        },
      );
      expect(res.status).toBe(204);
      expect(deleted).toEqual([`42:${DOC}`]);
    });
  });
});
