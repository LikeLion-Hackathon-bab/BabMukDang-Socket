import type { Provider } from '@nestjs/common';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { RoomHandlers, RoomStoreService, ServerService } from 'src/domain/room';
import {
  ROOM_SNAPSHOT_STORE,
  type RoomSnapshotStore,
} from 'src/domain/room/persistence/room-snapshot.store';
import { ChatHandlers } from 'src/domain/chat';
import { LocationHandlers, LocationService } from 'src/domain/location';
import { MenuHandlers, MenuService } from 'src/domain/menu';
import { RestaurantHandlers, RestaurantService } from 'src/domain/restaurant';
import {
  ExcludeMenuHandlers,
  ExcludeMenuService,
} from 'src/domain/exclude-menu';

/** 방 종류. 네임스페이스 이름이자 방 id 접두어('announcement:12')다 */
export type RoomKind = 'announcement' | 'invitation';

/**
 * 네임스페이스마다 따로 두는 방 저장소와, 그 저장소를 쓰는 핸들러·단계 서비스.
 * 모듈마다 새 인스턴스가 생기므로 공고와 초대의 방 상태가 섞이지 않는다.
 * 저장소는 token 으로 꺼내 쓰고(컨트롤러·시험), 같은 모듈 안에서는 RoomStoreService 클래스로 받는다.
 * 방 종류는 스냅샷 키 접두어를 정하므로 만들 때 정한다.
 */
export function roomNamespaceProviders(
  token: string,
  kind: RoomKind,
): Provider[] {
  return [
    {
      provide: token,
      useFactory: (
        logger: WsLogger,
        serverService: ServerService,
        snapshots?: RoomSnapshotStore,
      ) => {
        const store = new RoomStoreService(logger, serverService, snapshots);
        store.isInvitation = kind === 'invitation';
        return store;
      },
      inject: [
        WsLogger,
        ServerService,
        { token: ROOM_SNAPSHOT_STORE, optional: true },
      ],
    },
    { provide: RoomStoreService, useExisting: token },
    ServerService,
    RoomHandlers,
    ChatHandlers,
    LocationHandlers,
    LocationService,
    MenuHandlers,
    MenuService,
    ExcludeMenuHandlers,
    ExcludeMenuService,
    RestaurantHandlers,
    RestaurantService,
  ];
}
