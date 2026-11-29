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
