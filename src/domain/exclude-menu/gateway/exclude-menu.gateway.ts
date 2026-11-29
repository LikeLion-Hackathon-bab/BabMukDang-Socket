import { Injectable } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import type { ExcludeMenuDto } from '../dto/request.dto';
import { ExcludeMenuService } from '../services/exclude-menu.service';

@Injectable()
export class ExcludeMenuHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly excludeMenuService: ExcludeMenuService,
  ) {}
  server: Server;
  // ===== 메뉴 제외 관련 핸들러 =====

  handleExcludeMenu(
    client: Socket,
    payload: ExcludeMenuDto,
    roomId: string,
    userInfo: UserInfo,
  ) {
    // 화면이 보낸 객체를 그대로 저장하지 않는다. code·label 만 남긴다(보안 검토 소켓 입력 검사)
    const menu = { code: payload.code, label: payload.label };
    this.excludeMenuService.addUserExclusions(roomId, userInfo.userId, menu);
    this.logger.log(
      `User ${userInfo.userId} excluded menu ${menu.label} in room ${roomId}`,
    );
    const responseDto =
      this.excludeMenuService.getAllUserExclusionsSerialized(roomId);
    // 다른 참여자들에게 메뉴 제외 상태 변경 알림
    this.server.to(roomId).emit('menu-exclusion-updated', responseDto);
  }
}
