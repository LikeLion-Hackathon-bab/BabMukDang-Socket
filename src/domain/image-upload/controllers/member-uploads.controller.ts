import {
  BadRequestException,
  Controller,
  Delete,
  Param,
  UseGuards,
} from '@nestjs/common';
import { RoomKeyGuard } from '../../../room-key.guard';
import { S3Service } from '../service/s3.service';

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
}
