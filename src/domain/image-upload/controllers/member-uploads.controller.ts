import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RoomKeyGuard } from '../../../room-key.guard';
import {
  isOwnArticleKey,
  isOwnOwnerDocKey,
  S3Service,
} from '../service/s3.service';

/** 운영자 화면에서 서류를 볼 수 있는 시간(초). 화면을 열 때마다 새로 받는다 */
export const OWNER_DOC_VIEW_SECONDS = 300;

/** Spring 전용. 탈퇴한 회원의 사진 원본을 지운다. X-Room-Key 가 필요하다. */
@Controller('api/members')
@UseGuards(RoomKeyGuard)
export class MemberUploadsController {
  constructor(private readonly s3: S3Service) {}

  @Delete(':memberId/uploads')
  async deleteUploads(@Param('memberId') memberId: string) {
    if (!/^[1-9][0-9]{0,18}$/.test(memberId))
      throw new BadRequestException('invalid member id');
    return { deleted: await this.s3.deleteMemberUploads(memberId) };
  }

  /**
   * 그 회원이 올린 사진 한 장을 지운다. 사장님 등록증 사진을 확인 뒤 30일이 지나면 Spring 이 부른다.
   * 키는 그 회원 폴더(articles/ 또는 owner-docs/{회원번호}/...) 안의 것만 받는다. 없는 파일이어도 204.
   */
  @Delete(':memberId/uploads/one')
  @HttpCode(204)
  async deleteUpload(
    @Param('memberId') memberId: string,
    @Query('key') key: string | undefined,
  ) {
    if (!/^[1-9][0-9]{0,18}$/.test(memberId))
      throw new BadRequestException('invalid member id');
    if (
      typeof key !== 'string' ||
      (!isOwnArticleKey(memberId, key) && !isOwnOwnerDocKey(memberId, key))
    )
      throw new BadRequestException('invalid key');
    await this.s3.deleteMemberUpload(memberId, key);
  }

  /**
   * 사장님 등록증(비공개 서류)을 잠깐 볼 수 있는 서명 주소. Spring 운영자 API 만 부른다(#318).
   * owner-docs/{회원번호}/... 키만 받는다. 글 사진은 공개라 여기서 주지 않는다.
   */
  @Get(':memberId/uploads/owner-doc-url')
  async ownerDocUrl(
    @Param('memberId') memberId: string,
    @Query('key') key: string | undefined,
  ) {
    if (typeof key !== 'string' || !isOwnOwnerDocKey(memberId, key))
      throw new BadRequestException('invalid key');
    return {
      url: await this.s3.createOwnerDocViewUrl(
        memberId,
        key,
        OWNER_DOC_VIEW_SECONDS,
      ),
      expiresIn: OWNER_DOC_VIEW_SECONDS,
    };
  }
}
