import { Injectable } from '@nestjs/common';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { Server, Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import type { MenuActionDto } from '../dto/request.dto';
import { WsClient, WsRoom, WsUser } from 'src/domain/common/websoket.decorator';
import { MenuService } from '../services/menu.service';

@Injectable()
export class MenuHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly menuService: MenuService,
  ) {}
  server: Server;
  // ===== 메뉴 선택 관련 핸들러 =====
  handlePickMenu(
    @WsClient() client: Socket,
    payload: MenuActionDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    const { menuId } = payload;

    // 메뉴판에 없는 메뉴(알레르기·제외로 빠진 메뉴 포함)는 표로 받지 않는다
    const menus = this.menuService.getMenus(roomId);
    // 표는 메뉴 이름으로 모으므로(calculateFinalMenu) 이름만 받는다
    if (!menus.some((m) => m.label === menuId)) {
      this.logger.log(
        `Rejected pick-menu from ${userInfo.userId} in room ${roomId}: not on the ballot`,
      );
      client.emit('action-rejected', {
        reason: 'invalid',
        stage: 'menu',
        message: '메뉴판에 없는 메뉴예요. 다시 골라 주세요.',
      });
      return;
    }

    this.menuService.selectMenu(roomId, userInfo.userId, menuId);

    this.logger.log(
      `User ${userInfo.userId} picked menu ${menuId} in room ${roomId}`,
    );

    const responseDto = this.menuService.getAllUserSelectionsSerialized(roomId);
    // 다른 참여자들에게 메뉴 선택 상태 변경 알림
    this.server.to(roomId).emit('menu-pick-updated', responseDto);
  }
}
