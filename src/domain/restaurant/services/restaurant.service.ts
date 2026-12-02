import { Injectable, Logger } from '@nestjs/common';
import { BaseService } from 'src/domain/common/base.service';
import { Restaurant, RestaurantStore } from '../types/restaurant.type';
import {
  distanceMeters,
  SAME_PLACE_METERS,
} from 'src/domain/location/services/location.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import type { RoomStore } from 'src/domain/room/types/room.type';
import { AnnouncementStage } from 'src/domain/common/types/stage';
import { InvitationStage } from 'src/domain/common/types/stage';

/** 만남 장소에서 식당을 찾는 반경(m). 걸어서 25분 안쪽 */
export const RESTAURANT_SEARCH_RADIUS_M = 2000;

type RestaurantSearchResult = {
  documents: Array<{ id: string; place_name: string; x: string; y: string }>;
};

/** 검색 결과가 맨 앞에 둔 약속 장소 식당과 같은 곳인가(같은 카카오 id, 또는 같은 이름에 30m 안) */
function isPinnedPlace(r: Restaurant, pinned: Restaurant): boolean {
  if (String(r.id) === String(pinned.id)) return true;
  const name = (v: unknown) =>
    typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (name(r.name) === '' || name(r.name) !== name(pinned.name)) return false;
  return distanceMeters(r, pinned) <= SAME_PLACE_METERS;
}

@Injectable()
export class RestaurantService extends BaseService<RestaurantStore> {
  private readonly logger = new Logger(RestaurantService.name);
  /** 방별 진행 중인 초기화(Kakao 검색) */
  private readonly inflight = new Map<string, Promise<RestaurantStore>>();
  /** 검색 실패를 방 전체에 알렸고 아직 성공하지 못한 방 */
  private readonly searchFailed = new Set<string>();
  /** 검색이 실패한 시각. 이 간격 안에는 다시 검색하지 않는다(재접속·sync-room 반복으로 할당량을 쓰지 않게) */
  private readonly lastFailAt = new Map<string, number>();
  searchRetryMs = 10_000;
  private coolingDown(roomId: string): boolean {
    const at = this.lastFailAt.get(roomId);
    return at !== undefined && Date.now() - at < this.searchRetryMs;
  }
  /** Kakao 검색 시간 제한. 응답이 없으면 실패로 끝내 D2 안내가 나가게 한다(M4) */
  searchTimeoutMs = 5000;
  constructor(readonly roomStore: RoomStoreService) {
    super(roomStore);
    const eventEmitter = this.roomStore.getEventEmitter();
    eventEmitter.on(
      'request-final-state',
      ({
        roomId,
        stage,
      }: {
        roomId: string;
        stage: AnnouncementStage | InvitationStage;
      }) => {
        if (stage !== 'restaurant') return;
        const finalRestaurant = this.calculateFinalRestaurant(roomId);
        const finalState = this.roomStore.getFinalState(roomId);
        if (!finalState) return;
        finalState.restaurant = finalRestaurant;
        eventEmitter.emit('final-state-response', {
          roomId,
          finalState,
        });
      },
    );
    eventEmitter.on(
      'request-initial-state',
      ({
        roomId,
        stage,
        target,
      }: {
        roomId: string;
        stage: string;
        target?: string;
      }) => {
        if (stage !== 'restaurant') return;
        // 방금 실패했으면 다시 검색하지 않고 요청한 사람에게만 빈 후보를 보낸다(방 전체 안내도 다시 하지 않는다)
        if (
          !this.roomStore.getRoom(roomId)?.restaurant &&
          this.coolingDown(roomId)
        ) {
          eventEmitter.emit('initial-state-response', {
            roomId,
            target,
            stage,
            initialState: {
              initialRestaurants: [],
              restaurantUserList: [],
              searchFailed: true,
            },
          });
          return;
        }
        void this.getStepState(roomId)
          .then(async (initialState) => {
            // 약속 장소만 남기고 검색이 실패했던 방이면 다시 찾는다. 찾으면 방 전체에 새 목록을 보낸다
            if (await this.retryPendingSearch(roomId))
              this.searchFailed.add(roomId);
            // 검색 실패를 방 전체에 알린 뒤 첫 성공은 방 전체로 보낸다.
            // 다시 들어온 사람에게만 가면 나머지는 빈 화면에 남는다(재리뷰 V1-2)
            const toAll = this.searchFailed.delete(roomId);
            eventEmitter.emit('initial-state-response', {
              roomId,
              target: toAll ? undefined : target,
              stage,
              initialState: {
                ...initialState,
                restaurantUserList:
                  this.getRestaurantUserListSerialized(roomId),
              },
            });
          })
          .catch((error: unknown) => {
            // 실패 안내는 검색을 시작한 쪽이 한 번만 보낸다(initializeStep, 재리뷰 V1-3)
            this.logger.warn(
              `Failed to load restaurant choices: ${String(error)}`,
            );
          });
      },
    );
  }
  async getStepState(roomId: string): Promise<RestaurantStore | undefined> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }
    if (!room.restaurant) {
      await this.initializeStep(roomId);
    }
    return room.restaurant;
  }
  getStepStateSync(roomId: string): RestaurantStore | undefined {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }
    return room.restaurant;
  }
  async updateStepState(
    roomId: string,
    updateFn: (state: RestaurantStore) => void,
  ): Promise<RestaurantStore> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }
    if (room.stage !== 'restaurant') {
      this.throwError('Room is not in restaurant stage', roomId);
    }
    if (!room.restaurant) await this.initializeStep(roomId);
    if (!room.restaurant)
      this.throwError('Restaurant state not initialized', roomId);
    updateFn(room.restaurant);
    this.roomStore.bump(room);
    return room.restaurant;
  }
  async initializeStep(roomId: string): Promise<RestaurantStore> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }
    // 같은 방의 Kakao 검색이 진행 중이면 그 결과를 같이 쓴다. 단계 진입 직후 재접속하면
    // 검색이 두 번 돌아 늦게 끝난 쪽이 후보·선택을 덮거나 실패를 방송했다(M3, followups FU-1)
    let pending = this.inflight.get(roomId);
    if (!pending && this.coolingDown(roomId))
      throw new Error('Restaurant search is cooling down after a failure');
    if (!pending) {
      pending = this.createInitialState(roomId)
        .then((state) => {
          if (
            this.roomStore.getRoom(roomId) === room &&
            room.stage === 'restaurant' &&
            !room.restaurant
          ) {
            room.restaurant = state;
            this.lastFailAt.delete(roomId);
            // 재시작 뒤 검색을 다시 하지 않도록 목록도 저장한다(#75)
            this.roomStore.bump(room);
          }
          return room.restaurant ?? state;
        })
        .catch((error: unknown) => {
          this.notifySearchFailed(roomId, room);
          throw error;
        })
        .finally(() => this.inflight.delete(roomId));
      this.inflight.set(roomId, pending);
    }
    return pending;
  }
  /**
   * 검색이 실패해도 화면이 멈추지 않게 빈 후보와 안내를 방 전체에 보낸다(socket-tests D2).
   * room.restaurant 는 비워 둬서 재접속·다음 요청 때 검색을 다시 한다.
   */
  private notifySearchFailed(roomId: string, room: RoomStore) {
    // 방이 바뀌었거나, 단계가 넘어갔거나, 다른 검색이 이미 성공했으면 알리지 않는다(M3)
    if (this.roomStore.getRoom(roomId) !== room) return;
    if (room.stage !== 'restaurant' || room.restaurant) return;
    this.logger.error(`Restaurant search failed for room ${roomId}`);
    this.searchFailed.add(roomId);
    this.lastFailAt.set(roomId, Date.now());
    const eventEmitter = this.roomStore.getEventEmitter();
    eventEmitter.emit('initial-state-response', {
      roomId,
      stage: 'restaurant',
      initialState: {
        initialRestaurants: [],
        restaurantUserList: [],
        searchFailed: true,
      },
    });
    eventEmitter.emit('room-notice', {
      roomId,
      reason: 'search-failed',
      stage: 'restaurant',
      message: '식당을 불러오지 못했어요. 잠시 뒤 다시 들어와 주세요.',
    });
  }
  async resetStep(roomId: string): Promise<void> {
    const room = this.roomStore.getRoom(roomId);
    if (room && room.restaurant) {
      room.restaurant = await this.createInitialState(roomId);
      this.roomStore.bump(room);
      this.logger.log(`Reset restaurant state for room ${roomId}`);
    }
  }
  validateTransition(
    roomId: string,
    fromStage: AnnouncementStage | InvitationStage,
  ): boolean {
    if (fromStage !== 'restaurant') return false;
    return true;
  }
  validateStepState(roomId: string): boolean {
    const room = this.roomStore.getRoom(roomId);
    if (!room || room.stage !== 'restaurant') return false;
    return true;
  }
  validateBusinessRules(): boolean {
    return true;
  }

  private async createInitialState(roomId: string): Promise<RestaurantStore> {
    let menuLabel = this.roomStore.getRoom(roomId)?.final?.menu?.label;
    if (!menuLabel) {
      this.logger.error('Menu label not found', roomId);
      menuLabel = '';
    }
    const latitude = this.roomStore.getRoom(roomId)?.final?.location?.lat;
    const longitude = this.roomStore.getRoom(roomId)?.final?.location?.lng;
    // 약속 장소로 식당을 골랐으면 그 식당을 맨 앞에 둔다. 검색이 실패해도 그 식당은 고를 수 있다
    const pinned = this.pinnedRestaurant(roomId);
    let found: Restaurant[];
    try {
      found = await this.searchNear(menuLabel, latitude, longitude);
    } catch (error) {
      if (!pinned) throw error;
      // 약속 장소 식당은 고를 수 있게 남기고, 검색은 잠시 뒤 다시 한다(searchPending).
      // 실패 안내와 잠깐 쉬기는 검색이 아예 실패했을 때와 같다
      this.logger.warn(
        `Restaurant search failed, keeping meeting place only: ${String(error)}`,
      );
      this.lastFailAt.set(roomId, Date.now());
      this.roomStore.getEventEmitter().emit('room-notice', {
        roomId,
        reason: 'search-failed',
        stage: 'restaurant',
        message:
          '주변 식당을 불러오지 못했어요. 약속 장소 식당은 고를 수 있고, 잠시 뒤 다시 들어오면 다시 찾아요.',
      });
      return {
        initialRestaurants: [pinned],
        restaurantUserList: new Map(),
        searchPending: true,
      };
    }
    const initialRestaurants = pinned
      ? [pinned, ...found.filter((r) => !isPinnedPlace(r, pinned))]
      : found;
    return {
      initialRestaurants,
      restaurantUserList: new Map(),
    };
  }

  private async searchNear(
    menuLabel: string,
    latitude?: number,
    longitude?: number,
  ): Promise<Restaurant[]> {
    const res = await this.searchRestaurant(menuLabel, latitude, longitude);
    return res.documents.map((place) => ({
      ...place,
      name: place.place_name,
      lat: Number(place.y),
      lng: Number(place.x),
    }));
  }

  /**
   * 약속 장소 식당만 두고 검색이 실패했던 방이면 다시 검색해 뒤에 붙인다. 고른 표는 그대로 둔다.
   * 다시 실패하면 잠깐 쉬었다가 다음 요청 때 또 한다. 붙였으면 true
   */
  private retryPending: Map<string, Promise<boolean>> = new Map();
  async retryPendingSearch(roomId: string): Promise<boolean> {
    const room = this.roomStore.getRoom(roomId);
    const state = room?.restaurant;
    if (!room || !state?.searchPending || this.coolingDown(roomId))
      return false;
    let running = this.retryPending.get(roomId);
    if (!running) {
      running = this.searchNear(
        room.final?.menu?.label ?? '',
        room.final?.location?.lat,
        room.final?.location?.lng,
      )
        .then((found) => {
          if (this.roomStore.getRoom(roomId) !== room) return false;
          if (room.restaurant !== state || !state.searchPending) return false;
          const pinned = state.initialRestaurants.filter((r) => r.pinned);
          state.initialRestaurants = [
            ...pinned,
            ...found.filter((r) => !pinned.some((p) => isPinnedPlace(r, p))),
          ];
          delete state.searchPending;
          this.lastFailAt.delete(roomId);
          this.roomStore.bump(room);
          return true;
        })
        .catch((error: unknown) => {
          this.logger.warn(`Restaurant search retry failed: ${String(error)}`);
          this.lastFailAt.set(roomId, Date.now());
          return false;
        })
        .finally(() => this.retryPending.delete(roomId));
      this.retryPending.set(roomId, running);
    }
    return running;
  }

  /** 약속 장소가 식당(placeType 있음)이면 식당 후보 모양으로 바꾼다. 아니면 undefined */
  private pinnedRestaurant(roomId: string): Restaurant | undefined {
    const loc = this.roomStore.getFinalState(roomId)?.location;
    if (!loc?.placeType) return undefined;
    if (!Number.isFinite(loc.lat) || !Number.isFinite(loc.lng))
      return undefined;
    return {
      id: loc.placeId ?? `place-${loc.id}`,
      name: loc.placeName,
      place_name: loc.placeName,
      category_name: loc.placeType.label,
      road_address_name: loc.address,
      address_name: loc.address,
      ...(loc.placeUrl ? { place_url: loc.placeUrl } : {}),
      lat: loc.lat,
      lng: loc.lng,
      x: String(loc.lng),
      y: String(loc.lat),
      pinned: true,
    } as Restaurant;
  }

  private async searchRestaurant(
    menuLabel: string,
    latitude?: number,
    longitude?: number,
    address?: string,
  ): Promise<RestaurantSearchResult> {
    const url = new URL(
      '/v2/local/search/keyword',
      process.env.KAKAO_LOCAL_BASE_URL ?? 'https://dapi.kakao.com',
    ).toString();
    const headers = {
      Authorization: `KakaoAK ${process.env.KAKAO_REST_KEY}`,
    };

    const query: Record<string, string> = {
      query: menuLabel || '',
      category_group_code: 'FD6',
      size: '15',
    };
    // 만남 장소를 알면 걸어서 갈 거리(2km) 안에서 가까운 순으로 찾는다.
    // 예전에는 반경 10km·정확도순이라 다른 구 식당이 섞이고 지도가 서울 전체로 넓어졌다.
    // 가까운 순이라 식당이 많은 곳은 결과가 자연히 1km 안으로 모인다.
    if (latitude && longitude) {
      query.x = String(longitude);
      query.y = String(latitude);
      query.radius = String(RESTAURANT_SEARCH_RADIUS_M);
      query.sort = 'distance';
    } else {
      query.sort = 'accuracy';
    }
    if (address) {
      query.address = address;
    }
    const response = await fetch(`${url}?${new URLSearchParams(query)}`, {
      headers,
      signal: AbortSignal.timeout(this.searchTimeoutMs),
    });
    if (!response.ok)
      throw new Error(`Restaurant search failed (${response.status})`);
    return response.json() as Promise<RestaurantSearchResult>;
  }

  /**
   * 레스토랑을 선택/해제합니다
   */
  pickRestaurant(
    roomId: string,
    userId: string,
    restaurantId: string,
  ): boolean {
    // if (
    //   !this.validatePickRestaurant(roomId, { restaurantId, userId, isPicking })
    // ) {
    //   return false;
    // }
    const state = this.getStepStateSync(roomId);
    if (!state) return false;

    state.restaurantUserList.set(userId, restaurantId);
    this.bumpVersion(roomId);

    this.logger.log(
      `User ${userId} picked restaurant ${restaurantId} in room ${roomId}`,
    );
    return true;
  }

  // /**
  //  * 정렬 기준을 설정합니다
  //  */
  // setSortBy(
  //   roomId: string,
  //   sortBy: 'DIST' | 'POPULAR' | 'RATING' | 'PRICE' | 'OPEN_NOW',
  // ): boolean {
  //   if (!this.validateSetSortBy({ sortBy })) return false;

  //   this.updateStepState(roomId, (state) => {
  //     state.sortBy = sortBy;
  //     state.lastActivity = Date.now();
  //   });

  //   this.logger.log(`Set sort by to ${sortBy} in room ${roomId}`);
  //   return true;
  // }

  // /**
  //  * 필터를 설정합니다
  //  */
  // setFilters(
  //   roomId: string,
  //   filters: { categories?: string[]; priceLevels?: number[] },
  // ): boolean {
  //   if (
  //     !this.validateSetFilters({
  //       categories: filters.categories,
  //       priceLevels: filters.priceLevels,
  //     })
  //   ) {
  //     return false;
  //   }

  //   this.updateStepState(roomId, (state) => {
  //     state.filters = filters;
  //     state.lastActivity = Date.now();
  //   });

  //   this.logger.log(`Set filters in room ${roomId}`);
  //   return true;
  // }

  // /**
  //  * 투표 마감 시간을 설정합니다
  //  */
  // setVotingDeadline(roomId: string, deadline: number): boolean {
  //   if (deadline <= Date.now()) return false;

  //   this.updateStepState(roomId, (state) => {
  //     state.votingDeadline = deadline;
  //     state.lastActivity = Date.now();
  //   });

  //   this.logger.log(`Set voting deadline to ${deadline} in room ${roomId}`);
  //   return true;
  // }

  /**
   * 레스토랑 목록을 가져옵니다
   */
  getRestaurants(roomId: string): Restaurant[] {
    const state = this.getStepStateSync(roomId);
    return state ? state.initialRestaurants : [];
  }

  /**
   * 특정 레스토랑을 가져옵니다
   */
  getRestaurant(roomId: string, restaurantId: string): Restaurant | undefined {
    const state = this.getStepStateSync(roomId);
    return state?.initialRestaurants.find(
      (restaurant) => restaurant.id === restaurantId,
    );
  }

  /**
   * 사용자의 선택을 가져옵니다
   */
  getUserPicks(roomId: string, userId: string): string[] {
    const state = this.getStepStateSync(roomId);
    if (!state) return [];

    const picks = state.restaurantUserList.get(userId);
    return picks ? Array.from(picks) : [];
  }

  /**
   * 모든 사용자의 선택을 가져옵니다
   */
  getAllUserPicks(roomId: string): Map<string, string> {
    const state = this.getStepStateSync(roomId);
    if (!state) return new Map();
    return state.restaurantUserList;
  }

  getRestaurantUserListSerialized(roomId: string): {
    restaurantId: string;
    userId: string;
  }[] {
    const state = this.getStepStateSync(roomId);
    if (!state) return [];
    const restaurantUserList = state.restaurantUserList;
    const serializedRestaurantUserList = Array.from(
      restaurantUserList.entries(),
    ).map(([userId, restaurantId]) => ({
      userId,
      restaurantId,
    }));
    return serializedRestaurantUserList;
  }

  calculateFinalRestaurant(roomId: string): Restaurant | undefined {
    const state = this.getStepStateSync(roomId);
    if (!state) return undefined;
    const room = this.roomStore.getRoom(roomId);
    if (!room) return undefined;

    const votes = new Map<string, number>();
    state.restaurantUserList.forEach((restaurantId) => {
      votes.set(restaurantId, (votes.get(restaurantId) || 0) + 1);
    });
    const maxVotesRestaurantId = Array.from(votes.entries()).reduce(
      (max, [restaurantId, votes]) =>
        votes > max[1] ? [restaurantId, votes] : max,
      ['', 0],
    )[0];

    const finalRestaurant = this.getRestaurant(roomId, maxVotesRestaurantId);
    return finalRestaurant;
  }

  /**
   * 모든 참여자가 선택을 완료했는지 확인합니다
   */
  allUsersCompletedPicking(roomId: string): boolean {
    const state = this.getStepStateSync(roomId);
    if (!state) return false;

    const participants = this.getParticipants(roomId);
    if (!participants) return false;

    for (const [userId] of participants) {
      const picks = state.restaurantUserList.get(userId);
      if (!picks) {
        return false;
      }
    }

    return true;
  }
}
