import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { LoggerModule } from './domain/common/logger/logger.module';
import { AnnouncementModule } from './namespace/announcement.module';
import { InvitationModule } from './namespace/invitation.module';
import { ImageUploadModule } from './domain/image-upload/image-upload.module';
import { HttpModule } from '@nestjs/axios';
import { ServerService } from './domain/room/services/server.service';
import { RoomPersistenceModule } from './domain/room/persistence/room-persistence.module';
import { WsRateLimitModule } from './domain/common/ws-rate-limit.module';
@Module({
  imports: [
    RoomPersistenceModule,
    WsRateLimitModule,
    AnnouncementModule,
    InvitationModule,
    LoggerModule,
    ImageUploadModule,
    HttpModule,
    ConfigModule.forRoot({ cache: true, isGlobal: true }),
    JwtModule.register({
      global: true,
      secret: process.env.JWT_SECRET,
      signOptions: { expiresIn: '1h' },
    }),
  ],
  controllers: [AppController],
  providers: [ServerService],
})
export class AppModule {}
