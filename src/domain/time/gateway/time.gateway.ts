import { Injectable } from '@nestjs/common';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { Server, Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import {
  PICK_TIMES_MAX,
  parseStringList,
  rejectInvalid,
} from 'src/domain/common/ws-payload';
import { TimeService } from '../services/time.service';

@Injectable()
export class TimeHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly timeService: TimeService,
  ) {}
  server: Server;

  handlePickTimes(
    client: Socket,
    payload: unknown,
    roomId: string,
    userInfo: UserInfo,
  ) {
    const times = parseStringList(payload, 'times', PICK_TIMES_MAX);
    if (!times) {
      rejectInvalid(client, 'pick-times');
      return;
    }
    this.timeService.pickMany(roomId, userInfo.userId, times);
    this.logger.log(
      `User ${userInfo.userId} picked times [${times.join(', ')}] in room ${roomId}`,
    );
    const responseDto = this.timeService.getSerialized(roomId);
    this.server.to(roomId).emit('time-updated', responseDto);
  }
}
