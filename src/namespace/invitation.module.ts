import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { JwtService } from '@nestjs/jwt';
import { DateHandlers, DateService } from 'src/domain/date';
import { TimeHandlers, TimeService } from 'src/domain/time';
import { InvitationGateway } from './invitation.gateway';
import { INVITATION_ROOM_STORE } from './invitation.handlers';
import { roomNamespaceProviders } from './room-namespace.providers';

@Module({
  imports: [HttpModule],
  providers: [
    JwtService,
    InvitationGateway,
    ...roomNamespaceProviders(INVITATION_ROOM_STORE, 'invitation'),
    // 초대방에만 있는 날짜·시간 고르기
    DateHandlers,
    DateService,
    TimeHandlers,
    TimeService,
  ],
  exports: [InvitationGateway, INVITATION_ROOM_STORE],
})
export class InvitationModule {}
