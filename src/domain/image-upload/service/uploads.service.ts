// uploads.service.ts
import { v4 as uuid } from 'uuid';
import { OWNER_DOC_PREFIX, S3Service } from './s3.service';
import { CdnService } from './cdn.service';
import { BadRequestException, Injectable } from '@nestjs/common';
import { MAX_UPLOAD_BYTES } from '../dto/presign.dto';

const IMAGE_TYPES = /^image\/(png|jpe?g|webp|gif|avif)$/;

type PresignInput = { userId: string; contentType: string; size: number };

/** 형식·크기·사용자 id 를 확인한다. 실패하면 400 */
function check(opts: PresignInput) {
  if (!IMAGE_TYPES.test(opts.contentType))
    throw new BadRequestException('지원하지 않는 사진 형식이에요.');
  if (
    !Number.isInteger(opts.size) ||
    opts.size < 1 ||
    opts.size > MAX_UPLOAD_BYTES
  )
    throw new BadRequestException('사진 용량은 10MB까지 올릴 수 있어요.');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(opts.userId))
    throw new BadRequestException('사용자 정보가 올바르지 않아요.');
}

@Injectable()
export class UploadsService {
  constructor(
    private s3: S3Service,
    private cdn: CdnService,
  ) {}

  private keyForArticle(userId: string, ext: string) {
    return `articles/${userId}/${new Date().toISOString().slice(0, 10)}/${uuid()}.${ext}`;
  }

  private keyForProfile(userId: string, ext: string) {
    return `profiles/${userId}/${new Date().toISOString().slice(0, 10)}/${uuid()}.${ext}`;
  }

  async presignForArticle(opts: PresignInput) {
    check(opts);
    const ext = mimeToExt(opts.contentType);
    const key = this.keyForArticle(opts.userId, ext);
    const putUrl = await this.s3.createArticlePresignedPutUrl(
      key,
      opts.contentType,
      opts.size,
      300,
    );
    const cdnUrl = this.cdn.publicUrl(key);
    return { key, putUrl, cdnUrl };
  }

  /**
   * 사장님 사업자등록증 같은 비공개 서류(#318). CDN 주소를 돌려주지 않는다.
   * 화면은 키만 Spring 에 보내고, 운영자는 짧은 서명 주소로만 본다.
   */
  async presignForOwnerDoc(opts: PresignInput) {
    check(opts);
    const ext = mimeToExt(opts.contentType);
    const key = `${OWNER_DOC_PREFIX}/${opts.userId}/${new Date().toISOString().slice(0, 10)}/${uuid()}.${ext}`;
    const putUrl = await this.s3.createOwnerDocPresignedPutUrl(
      key,
      opts.contentType,
      opts.size,
      300,
    );
    return { key, putUrl };
  }

  async presignForProfile(opts: PresignInput) {
    check(opts);
    const ext = mimeToExt(opts.contentType);
    const key = this.keyForProfile(opts.userId, ext);
    const putUrl = await this.s3.createProfilePresignedPutUrl(
      key,
      opts.contentType,
      opts.size,
      300,
    );
    const cdnUrl = this.cdn.publicUrl(key);
    return { key, putUrl, cdnUrl };
  }
}

function mimeToExt(ct: string) {
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  if (ct.includes('png')) return 'png';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('avif')) return 'avif';
  return 'bin';
}
