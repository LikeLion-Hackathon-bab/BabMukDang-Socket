// uploads.controller.ts
import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { UploadsService } from '../service/uploads.service';
import {
  PresignArticleDto,
  PresignOwnerDocDto,
  PresignProfileDto,
} from '../dto/presign.dto';
import { HttpJwtGuard, type AuthedRequest } from '../http-jwt.guard';
import { UploadRateGuard } from '../upload-rate.guard';

@Controller('uploads')
// 로그인 확인 뒤 사용자별 횟수를 센다. 이 컨트롤러에 새 서명 경로가 생겨도 같이 걸린다
@UseGuards(HttpJwtGuard, UploadRateGuard)
export class UploadsController {
  constructor(private uploads: UploadsService) {}

  @Post('presign-article')
  async presignArticle(
    @Req() req: AuthedRequest,
    @Body() dto: PresignArticleDto,
  ) {
    const { key, putUrl, cdnUrl } = await this.uploads.presignForArticle({
      userId: req.authUserId!,
      contentType: dto.contentType,
      size: dto.size,
    });
    return { key, putUrl, cdnUrl }; // 프론트가 이 cdnUrl을 그대로 ArticlePostRequest.imageUrl에 사용
  }

  /** 사장님 사업자등록증(비공개). 키와 올리기 주소만 준다. CDN 주소는 없다(#318) */
  @Post('presign-owner-doc')
  async presignOwnerDoc(
    @Req() req: AuthedRequest,
    @Body() dto: PresignOwnerDocDto,
  ) {
    return this.uploads.presignForOwnerDoc({
      userId: req.authUserId!,
      contentType: dto.contentType,
      size: dto.size,
    });
  }

  @Post('presign-profile')
  async presignProfile(
    @Req() req: AuthedRequest,
    @Body() dto: PresignProfileDto,
  ) {
    const { key, putUrl, cdnUrl } = await this.uploads.presignForProfile({
      userId: req.authUserId!,
      contentType: dto.contentType,
      size: dto.size,
    });
    return { key, putUrl, cdnUrl };
  }
}
