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
  server!: Server;
  // ===== 메뉴 제외 관련 핸들러 =====

  handleExcludeMenu(
    client: Socket,
    payload: ExcludeMenuDto,
    roomId: string,
    userInfo: UserInfo,
  ) {
    // 화면에 보여 준 최근 메뉴(참여자 누구의 것이든)만 제외할 수 있다.
    // 아무 코드나 받으면 한 사람이 제외 목록을 끝없이 늘려 방 전체에 방송하게 된다
    const recent =
      this.excludeMenuService.roomStore.getRoom(roomId)?.recentMenu;
    const known = Array.from(recent?.values() ?? [])
      .flat()
      .find((m) => m?.code === payload.code);
    if (!known) {
      this.logger.log(
        `Rejected exclude-menu from ${userInfo.userId} in room ${roomId}: not a recent menu`,
      );
      client.emit('action-rejected', {
        reason: 'invalid',
        stage: 'exclude-menu',
        message: '목록에 없는 메뉴예요. 다시 골라 주세요.',
      });
      return;
    }
    // 화면이 보낸 객체를 그대로 저장하지 않는다. 서버가 가진 code·label 만 남긴다(보안 검토 소켓 입력 검사)
    const menu = { code: known.code, label: known.label };
    this.excludeMenuService.addUserExclusions(roomId, userInfo.userId, menu);
    this.logger.debug(
      `User ${userInfo.userId} excluded menu ${menu.label} in room ${roomId}`,
    );
    const responseDto =
      this.excludeMenuService.getAllUserExclusionsSerialized(roomId);
    // 다른 참여자들에게 메뉴 제외 상태 변경 알림
    this.server.to(roomId).emit('menu-exclusion-updated', responseDto);
  }
}
