import { Module } from '@nestjs/common';
import { AnnouncementGateway } from './announcement.gateway';
import { JwtService } from '@nestjs/jwt';
// Removed domain module imports; using namespaced providers instead
import {
  ROOM_NAMESPACE_PREFIX,
  RoomStoreService,
  ServerService,
} from 'src/domain/room';
import { RoomHandlers } from 'src/domain/room';
import { ChatHandlers } from 'src/domain/chat';
import { RestaurantHandlers } from 'src/domain/restaurant';
import { LocationHandlers } from 'src/domain/location';
import { MenuHandlers } from 'src/domain/menu';
import { LocationService } from 'src/domain/location';
import { MenuService } from 'src/domain/menu';
import { ExcludeMenuService } from 'src/domain/exclude-menu';
import { ExcludeMenuHandlers } from 'src/domain/exclude-menu';
import {
  ANNOUNCEMENT_ROOM_STORE,
  AnnouncementChatHandlers,
  AnnouncementExcludeMenuHandlers,
  AnnouncementRestaurantHandlers,
  AnnouncementRoomHandlers,
  AnnouncementLocationHandlers,
  AnnouncementMenuHandlers,
} from './announcement.handlers';
import { RestaurantService } from 'src/domain/restaurant';
import { HttpModule } from '@nestjs/axios';
// import { WsContextInterceptor } from 'src/domain/common/logger/ws-context.interceptor';
@Module({
  providers: [
    JwtService,
    AnnouncementGateway,
    // provide namespaced room store
    // 이 모듈의 방 저장소가 쓸 접두어. 모듈 안에서만 보이므로 두 namespace 가 서로 다른 값을 받는다
    { provide: ROOM_NAMESPACE_PREFIX, useValue: 'announcement:' },
    { provide: ANNOUNCEMENT_ROOM_STORE, useClass: RoomStoreService },
    // override base handler tokens with namespaced versions
    { provide: RoomHandlers, useClass: AnnouncementRoomHandlers },
    { provide: ChatHandlers, useClass: AnnouncementChatHandlers },
    { provide: RestaurantHandlers, useClass: AnnouncementRestaurantHandlers },
    { provide: LocationHandlers, useClass: AnnouncementLocationHandlers },
    { provide: MenuHandlers, useClass: AnnouncementMenuHandlers },
    { provide: ExcludeMenuHandlers, useClass: AnnouncementExcludeMenuHandlers },
    // namespace-bound domain services
    {
      provide: LocationService,
      useFactory: (store: RoomStoreService) => new LocationService(store),
      inject: [ANNOUNCEMENT_ROOM_STORE],
    },
    {
      provide: MenuService,
      useFactory: (store: RoomStoreService) => new MenuService(store),
      inject: [ANNOUNCEMENT_ROOM_STORE],
    },
    {
      provide: ExcludeMenuService,
      useFactory: (store: RoomStoreService) => new ExcludeMenuService(store),
      inject: [ANNOUNCEMENT_ROOM_STORE],
    },
    {
      provide: RestaurantService,
      useFactory: (store: RoomStoreService) => new RestaurantService(store),
      inject: [ANNOUNCEMENT_ROOM_STORE],
    },
    ServerService,
  ],
  imports: [HttpModule],
  exports: [AnnouncementGateway, ANNOUNCEMENT_ROOM_STORE],
})
export class AnnouncementModule {}
