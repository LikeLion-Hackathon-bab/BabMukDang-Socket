import { Injectable } from '@nestjs/common';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { Server, Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import { TimeService } from '../services/time.service';
import type { TimePickDto } from '../dto';
import {
  hasPastRange,
  PAST_TIME_MESSAGE,
  pastCutoffMinutes,
} from '../services/past-time';

@Injectable()
export class TimeHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly timeService: TimeService,
  ) {}
  server!: Server;

  handlePickTimes(
    client: Socket,
    payload: TimePickDto,
    roomId: string,
    userInfo: UserInfo,
  ) {
    const { times } = payload;
    // 확정 날짜가 오늘이면 지금 이후에 시작하는 칸만 받는다. 지난 칸이 하나라도 있으면 저장하지 않고
    // 보낸 사람에게만 알린 뒤, 화면을 맞출 수 있게 지금 집계를 다시 보낸다.
    const cutoff = pastCutoffMinutes(
      this.timeService.roomStore.getFinalState(roomId)?.date,
    );
    if (hasPastRange(times, cutoff)) {
      this.logger.log(
        `Rejected past times [${times.join(', ')}] from ${userInfo.userId} in room ${roomId}`,
      );
      client.emit('action-rejected', {
        reason: 'past-time',
        stage: 'time',
        message: PAST_TIME_MESSAGE,
      });
      client.emit('time-updated', this.timeService.getSerialized(roomId));
      return;
    }
    this.timeService.pickMany(roomId, userInfo.userId, times);
    this.logger.debug(
      `User ${userInfo.userId} picked times [${times.join(', ')}] in room ${roomId}`,
    );
    const responseDto = this.timeService.getSerialized(roomId);
    this.server.to(roomId).emit('time-updated', responseDto);
  }
}
