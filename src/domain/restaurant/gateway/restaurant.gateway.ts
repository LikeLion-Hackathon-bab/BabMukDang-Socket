import { Injectable } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import type { RestaurantActionDto } from '../dto/request.dto';
import { RestaurantService } from '../services/restaurant.service';

@Injectable()
export class RestaurantHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly restaurantService: RestaurantService,
  ) {}
  // ===== 식당 선택 관련 핸들러 =====
  server: Server;

  handlePickRestaurant(
    client: Socket,
    payload: RestaurantActionDto,
    roomId: string,
    userInfo: UserInfo,
  ) {
    const { restaurantId } = payload;

    // 후보 목록에 없는 식당은 받지 않는다. 받으면 선택 완료로 세고, 그 표가 이기면 확정 식당이 비어 저장에 실패한다
    if (!this.restaurantService.getRestaurant(roomId, restaurantId)) {
      this.logger.log(
        `Rejected pick-restaurant from ${userInfo.userId} in room ${roomId}: not a candidate`,
      );
      client.emit('action-rejected', {
        reason: 'invalid',
        stage: 'restaurant',
        message: '목록에 없는 식당이에요. 다시 골라 주세요.',
      });
      return;
    }

    this.restaurantService.pickRestaurant(
      roomId,
      userInfo.userId,
      restaurantId,
    );

    this.logger.log(
      `User ${userInfo.userId} picked restaurant ${restaurantId} in room ${roomId}`,
    );

    const responseDto =
      this.restaurantService.getRestaurantUserListSerialized(roomId);
    this.server.to(roomId).emit('restaurant-pick-updated', responseDto);
  }
}
