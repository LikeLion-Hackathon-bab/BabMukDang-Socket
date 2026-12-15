// s3.service.ts
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Logger } from '@nestjs/common';

/**
 * 액세스 키 두 값이 모두 있을 때만 명시 자격증명을 넘긴다.
 * 없으면 credentials 를 생략해 SDK 기본 체인(환경·EC2 인스턴스 역할/IMDS 등)을 쓴다.
 */
export function s3ClientConfig(
  env: NodeJS.ProcessEnv = process.env,
): S3ClientConfig {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  // 하나만 있으면 설정 실수일 가능성이 크다. 기본 자격증명 체인으로 넘어가지만 드러나게 남긴다(리뷰 S11)
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey))
    new Logger('S3').warn(
      'AWS_ACCESS_KEY_ID 와 AWS_SECRET_ACCESS_KEY 중 하나만 설정됐습니다. 기본 자격증명 체인을 씁니다.',
    );
  return {
    region: env.AWS_REGION!,
    // SDK 기본값(WHEN_SUPPORTED)이면 서명 URL 에 빈 본문 CRC32(x-amz-checksum-crc32=AAAAAA==)가 붙어
    // 실제 파일 PUT 이 체크섬 불일치로 거부될 수 있다. 필요할 때만 계산한다(재리뷰 조건 2)
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    ...(accessKeyId && secretAccessKey
      ? { credentials: { accessKeyId, secretAccessKey } }
      : {}),
  };
}

/**
 * 서명에 넣는 헤더. 형식과 크기가 서명과 다르면 S3 가 403 으로 거부한다(보안 리뷰 S3).
 * presigned PUT 은 범위 조건을 못 걸므로 크기는 정확한 Content-Length 로 묶는다.
 */
export const SIGNED_UPLOAD_HEADERS = new Set([
  'content-type',
  'content-length',
]);

/** 그 회원이 올린 글 사진 키인가. 다른 회원·다른 폴더·경로 조작(..)은 받지 않는다 */
export function isOwnArticleKey(memberId: string, key: string): boolean {
  if (!/^[1-9][0-9]{0,18}$/.test(memberId)) return false;
  return new RegExp(
    `^articles/${memberId}/\\d{4}-\\d{2}-\\d{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]{2,5}$`,
  ).test(key);
}

/**
 * 사장님 사업자등록증 같은 비공개 서류 키(#318). 글 사진 버킷 안 owner-docs/ 아래에 두고
 * CDN 주소를 만들지 않는다. 운영자만 짧은 서명 주소(GET)로 본다.
 */
export const OWNER_DOC_PREFIX = 'owner-docs';

export function isOwnOwnerDocKey(memberId: string, key: string): boolean {
  if (!/^[1-9][0-9]{0,18}$/.test(memberId)) return false;
  return new RegExp(
    `^${OWNER_DOC_PREFIX}/${memberId}/\\d{4}-\\d{2}-\\d{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]{2,5}$`,
  ).test(key);
}

export class S3Service {
  // 설정은 한 번만 만든다. 두 번 부르면 키 설정 경고가 기동 때 두 번 찍혔다(재리뷰 R2-13)
  private readonly config = s3ClientConfig();
  private articleS3 = new S3Client(this.config);
  private profileS3 = new S3Client(this.config);
  private articleBucket = process.env.S3_ARTICLE_BUCKET!;
  private profileBucket = process.env.S3_PROFILE_BUCKET!;

  async createArticlePresignedPutUrl(
    key: string,
    contentType: string,
    size: number,
    expires = 300,
  ) {
    const cmd = new PutObjectCommand({
      Bucket: this.articleBucket,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
      // 버킷은 private 가정 (CloudFront OAC/OAI로 서빙)
    });
    const url = await getSignedUrl(this.articleS3, cmd, {
      expiresIn: expires,
      signableHeaders: SIGNED_UPLOAD_HEADERS,
    });
    return url;
  }

  async createProfilePresignedPutUrl(
    key: string,
    contentType: string,
    size: number,
    expires = 300,
  ) {
    const cmd = new PutObjectCommand({
      Bucket: this.profileBucket,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
      // 버킷은 private 가정 (CloudFront OAC/OAI로 서빙)
    });
    const url = await getSignedUrl(this.profileS3, cmd, {
      expiresIn: expires,
      signableHeaders: SIGNED_UPLOAD_HEADERS,
    });
    return url;
  }

  /** 비공개 서류 올리기 서명(PUT). 글 사진 버킷에 두되 CDN 주소는 만들지 않는다(#318) */
  async createOwnerDocPresignedPutUrl(
    key: string,
    contentType: string,
    size: number,
    expires = 300,
  ) {
    const cmd = new PutObjectCommand({
      Bucket: this.articleBucket,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
    });
    return getSignedUrl(this.articleS3, cmd, {
      expiresIn: expires,
      signableHeaders: SIGNED_UPLOAD_HEADERS,
    });
  }

  /**
   * 비공개 서류를 잠깐 볼 수 있는 서명 주소(GET). 운영자 화면에서만 쓴다(#318).
   * 브라우저·프록시가 저장하지 않게 응답 헤더를 no-store 로 바꾼다.
   */
  async createOwnerDocViewUrl(memberId: string, key: string, expires = 300) {
    if (!isOwnOwnerDocKey(memberId, key)) throw new Error('invalid key');
    const cmd = new GetObjectCommand({
      Bucket: this.articleBucket,
      Key: key,
      ResponseCacheControl: 'no-store',
      ResponseContentDisposition: 'inline',
    });
    return getSignedUrl(this.articleS3, cmd, { expiresIn: expires });
  }

  /**
   * 그 회원이 올린 원본 한 장을 지운다(사장님 등록증 사진 30일 뒤 삭제).
   * 키는 articles/ 또는 owner-docs/{회원번호}/{날짜}/{uuid}.{확장자} 모양만 받는다. 없는 파일이어도 성공(여러 번 불러도 같다).
   */
  async deleteMemberUpload(memberId: string, key: string): Promise<void> {
    if (!isOwnArticleKey(memberId, key) && !isOwnOwnerDocKey(memberId, key))
      throw new Error('invalid key');
    await this.articleS3.send(
      new DeleteObjectCommand({ Bucket: this.articleBucket, Key: key }),
    );
  }

  /**
   * 탈퇴한 회원이 올린 사진 원본을 지운다(개인정보 처리방침: 30일 안에 삭제).
   * 올릴 때 키가 articles/{회원번호}/..., owner-docs/{회원번호}/..., profiles/{회원번호}/... 라서 접두어로 찾는다.
   * 여러 번 불러도 결과가 같다. 지운 개수를 돌려준다.
   */
  async deleteMemberUploads(memberId: string): Promise<number> {
    if (!/^[1-9][0-9]{0,18}$/.test(memberId))
      throw new Error('invalid member id');
    let deleted = 0;
    for (const [client, bucket, prefix] of [
      [this.articleS3, this.articleBucket, `articles/${memberId}/`],
      [this.articleS3, this.articleBucket, `${OWNER_DOC_PREFIX}/${memberId}/`],
      [this.profileS3, this.profileBucket, `profiles/${memberId}/`],
    ] as const) {
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        const keys = (page.Contents ?? [])
          .map((o) => o.Key)
          .filter((k): k is string => !!k);
        if (keys.length > 0) {
          const res = await client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
            }),
          );
          if (res.Errors && res.Errors.length > 0)
            throw new Error(`delete failed: ${res.Errors.length}`);
          deleted += keys.length;
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    }
    return deleted;
  }
}
