import { Module } from '@nestjs/common';
import { UploadsController } from './controllers/uploads.controller';
import { MemberUploadsController } from './controllers/member-uploads.controller';
import { UploadsService } from './service/uploads.service';
import { S3Service } from './service/s3.service';
import { CdnService } from './service/cdn.service';
import { JwtService } from '@nestjs/jwt';
import { HttpJwtGuard } from './http-jwt.guard';
import {
  createUploadRateCounter,
  UPLOAD_RATE_COUNTER,
  UploadRateGuard,
} from './upload-rate.guard';

@Module({
  controllers: [UploadsController, MemberUploadsController],
  providers: [
    UploadsService,
    S3Service,
    CdnService,
    JwtService,
    HttpJwtGuard,
    {
      provide: UPLOAD_RATE_COUNTER,
      useFactory: () => createUploadRateCounter(),
    },
    UploadRateGuard,
  ],
})
export class ImageUploadModule {}
