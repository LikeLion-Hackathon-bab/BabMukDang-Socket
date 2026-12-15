import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { isOwnArticleKey, isOwnOwnerDocKey, S3Service } from './s3.service';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://signed.test/x'),
}));

jest.mock('@aws-sdk/client-s3', () => {
  const actual =
    jest.requireActual<typeof import('@aws-sdk/client-s3')>(
      '@aws-sdk/client-s3',
    );
  return { ...actual, S3Client: jest.fn() };
});

const KEY = 'articles/7/2026-12-13/0f8fad5b-d9cb-469f-a165-70867728950e.jpg';

describe('회원 글 사진 한 장 지우기(사장님 등록증 사진)', () => {
  let send: jest.Mock;

  beforeEach(() => {
    process.env.AWS_REGION = 'ap-northeast-2';
    process.env.S3_ARTICLE_BUCKET = 'article-bucket';
    process.env.S3_PROFILE_BUCKET = 'profile-bucket';
    send = jest.fn().mockResolvedValue({});
    (S3Client as unknown as jest.Mock).mockImplementation(() => ({ send }));
  });

  it('그 회원 폴더의 키 하나만 글 사진 버킷에서 지운다', async () => {
    await new S3Service().deleteMemberUpload('7', KEY);
    expect(send).toHaveBeenCalledTimes(1);
    const cmd = (send.mock.calls as unknown[][])[0][0] as DeleteObjectCommand;
    expect(cmd).toBeInstanceOf(DeleteObjectCommand);
    expect(cmd.input).toEqual({ Bucket: 'article-bucket', Key: KEY });
  });

  it.each([
    ['다른 회원', '8', KEY],
    ['프로필 폴더', '7', KEY.replace('articles/', 'profiles/')],
    ['경로 조작', '7', 'articles/7/../8/2026-12-13/x.jpg'],
    ['폴더 통째', '7', 'articles/7/'],
    ['앞에 슬래시', '7', `/${KEY}`],
    ['대문자 uuid', '7', KEY.toUpperCase().replace('ARTICLES', 'articles')],
  ])('%s 키는 지우지 않는다', async (_name, member, key) => {
    expect(isOwnArticleKey(member, key)).toBe(false);
    await expect(
      new S3Service().deleteMemberUpload(member, key),
    ).rejects.toThrow('invalid key');
    expect(send).not.toHaveBeenCalled();
  });
});

const DOC = 'owner-docs/7/2026-12-16/0f8fad5b-d9cb-469f-a165-70867728950e.jpg';

describe('사장님 서류(비공개) 키(#318)', () => {
  let send: jest.Mock;

  beforeEach(() => {
    process.env.AWS_REGION = 'ap-northeast-2';
    process.env.S3_ARTICLE_BUCKET = 'article-bucket';
    process.env.S3_PROFILE_BUCKET = 'profile-bucket';
    send = jest.fn().mockResolvedValue({});
    (S3Client as unknown as jest.Mock).mockImplementation(() => ({ send }));
    (getSignedUrl as jest.Mock).mockClear();
  });

  it('그 회원 서류 키만 맞다', () => {
    expect(isOwnOwnerDocKey('7', DOC)).toBe(true);
    expect(isOwnOwnerDocKey('8', DOC)).toBe(false);
    expect(isOwnOwnerDocKey('7', DOC.replace('owner-docs/', 'articles/'))).toBe(
      false,
    );
    expect(isOwnOwnerDocKey('7', 'owner-docs/7/../8/2026-12-16/a.jpg')).toBe(
      false,
    );
  });

  it('서류 한 장 지우기도 같은 버킷에서 한다', async () => {
    await new S3Service().deleteMemberUpload('7', DOC);
    const cmd = (send.mock.calls as unknown[][])[0][0] as DeleteObjectCommand;
    expect(cmd.input).toEqual({ Bucket: 'article-bucket', Key: DOC });
  });

  it('보기 주소는 5분, 저장하지 말라는 응답 헤더를 넣는다', async () => {
    const url = await new S3Service().createOwnerDocViewUrl('7', DOC, 300);
    expect(url).toBe('https://signed.test/x');
    const [, cmd, opts] = (getSignedUrl as jest.Mock).mock.calls[0] as [
      unknown,
      { input: Record<string, unknown> },
      { expiresIn: number },
    ];
    expect(cmd.input).toMatchObject({
      Bucket: 'article-bucket',
      Key: DOC,
      ResponseCacheControl: 'no-store',
    });
    expect(opts.expiresIn).toBe(300);
  });

  it('남의 서류 보기 주소는 만들지 않는다', async () => {
    await expect(
      new S3Service().createOwnerDocViewUrl('8', DOC),
    ).rejects.toThrow('invalid key');
    expect(getSignedUrl).not.toHaveBeenCalled();
  });
});
