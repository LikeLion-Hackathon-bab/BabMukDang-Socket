import {
  BadRequestException,
  Controller,
  Delete,
  HttpCode,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RoomKeyGuard } from '../../../room-key.guard';
import { isOwnArticleKey, S3Service } from '../service/s3.service';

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
   * 그 회원이 올린 글 사진 한 장을 지운다. 사장님 등록증 사진을 확인 뒤 30일이 지나면 Spring 이 부른다.
   * 키는 그 회원 폴더(articles/{회원번호}/...) 안의 것만 받는다. 없는 파일이어도 204.
   */
  @Delete(':memberId/uploads/one')
  @HttpCode(204)
  async deleteUpload(
    @Param('memberId') memberId: string,
    @Query('key') key: string | undefined,
  ) {
    if (!/^[1-9][0-9]{0,18}$/.test(memberId))
      throw new BadRequestException('invalid member id');
    if (typeof key !== 'string' || !isOwnArticleKey(memberId, key))
      throw new BadRequestException('invalid key');
    await this.s3.deleteMemberUpload(memberId, key);
  }
}
