import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { S3Service } from './s3.service';

jest.mock('@aws-sdk/client-s3', () => {
  const actual =
    jest.requireActual<typeof import('@aws-sdk/client-s3')>(
      '@aws-sdk/client-s3',
    );
  return { ...actual, S3Client: jest.fn() };
});

describe('탈퇴 회원 사진 원본 삭제', () => {
  let send: jest.Mock;

  beforeEach(() => {
    process.env.AWS_REGION = 'ap-northeast-2';
    process.env.S3_ARTICLE_BUCKET = 'article-bucket';
    process.env.S3_PROFILE_BUCKET = 'profile-bucket';
    send = jest.fn();
    (S3Client as unknown as jest.Mock).mockImplementation(() => ({ send }));
  });

  it('회원 접두어 아래 파일만 찾아 페이지마다 지운다', async () => {
    send.mockImplementation((cmd: unknown) => {
      if (cmd instanceof ListObjectsV2Command) {
        const { Bucket, ContinuationToken, Prefix } = cmd.input;
        // 사장님 서류(owner-docs/)도 같은 글 사진 버킷에서 지운다(#318)
        if (Prefix === 'owner-docs/7/')
          return {
            Contents: [{ Key: 'owner-docs/7/c.jpg' }],
            IsTruncated: false,
          };
        if (Bucket === 'article-bucket' && !ContinuationToken)
          return {
            Contents: [{ Key: 'articles/7/a.jpg' }],
            IsTruncated: true,
            NextContinuationToken: 't2',
          };
        if (Bucket === 'article-bucket')
          return {
            Contents: [{ Key: 'articles/7/b.jpg' }],
            IsTruncated: false,
          };
        return { Contents: [], IsTruncated: false };
      }
      return { Errors: [] };
    });

    const n = await new S3Service().deleteMemberUploads('7');

    expect(n).toBe(3);
    const lists = send.mock.calls
      .map(([c]) => c as unknown)
      .filter(
        (c): c is ListObjectsV2Command => c instanceof ListObjectsV2Command,
      );
    expect(lists.map((c) => c.input.Prefix)).toEqual([
      'articles/7/',
      'articles/7/',
      'owner-docs/7/',
      'profiles/7/',
    ]);
    const deletes = send.mock.calls
      .map(([c]) => c as unknown)
      .filter(
        (c): c is DeleteObjectsCommand => c instanceof DeleteObjectsCommand,
      );
    expect(deletes).toHaveLength(3);
    expect(
      deletes.flatMap((c) => c.input.Delete!.Objects!.map((o) => o.Key)),
    ).toEqual(['articles/7/a.jpg', 'articles/7/b.jpg', 'owner-docs/7/c.jpg']);
  });

  it('숫자가 아닌 회원번호는 아무것도 지우지 않는다', async () => {
    for (const bad of ['0', '7/../8', '', 'abc', '7 '])
      await expect(new S3Service().deleteMemberUploads(bad)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it('일부를 지우지 못하면 실패로 알려 다시 시도하게 한다', async () => {
    send.mockImplementation((cmd: unknown) =>
      cmd instanceof ListObjectsV2Command
        ? { Contents: [{ Key: 'articles/7/a.jpg' }], IsTruncated: false }
        : { Errors: [{ Key: 'articles/7/a.jpg', Code: 'AccessDenied' }] },
    );
    await expect(new S3Service().deleteMemberUploads('7')).rejects.toThrow();
  });
});
