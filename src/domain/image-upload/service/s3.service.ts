// s3.service.ts
import {
  S3Client,
  PutObjectCommand,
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
}
