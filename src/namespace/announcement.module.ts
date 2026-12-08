import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { JwtService } from '@nestjs/jwt';
import { AnnouncementGateway } from './announcement.gateway';
import { ANNOUNCEMENT_ROOM_STORE } from './announcement.handlers';
import { roomNamespaceProviders } from './room-namespace.providers';

@Module({
  imports: [HttpModule],
  providers: [
    JwtService,
    AnnouncementGateway,
    ...roomNamespaceProviders(ANNOUNCEMENT_ROOM_STORE, 'announcement'),
  ],
  exports: [AnnouncementGateway, ANNOUNCEMENT_ROOM_STORE],
})
export class AnnouncementModule {}
