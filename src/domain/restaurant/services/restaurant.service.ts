import { Injectable, Logger } from '@nestjs/common';
import { menuSearchWord } from './menu-search-word';
import { BaseService } from 'src/domain/common/base.service';
import {
  FinalRestaurant,
  Restaurant,
  RestaurantStore,
} from '../types/restaurant.type';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import type { RoomStore } from 'src/domain/room/types/room.type';
import { AnnouncementStage } from 'src/domain/common/types/stage';
import { InvitationStage } from 'src/domain/common/types/stage';
import { KakaoLocal, KakaoPlaceDoc } from 'src/domain/common/kakao-local';
import { kakaoPlaceUrl } from 'src/domain/common/place-ref';

/** 만남 장소에서 식당을 찾는 반경(m). 걸어서 25분 안쪽 */
export const RESTAURANT_SEARCH_RADIUS_M = 2000;
/** 식당 검색 분류: 음식점 */
const RESTAURANT_GROUP = 'FD6';

/** 화면에 보낼 후보 목록. 이번 응답에만 쓰고 저장하지 않는다 */
export interface RestaurantView {
  store: RestaurantStore;
  restaurants: Restaurant[];
  /** 다시 검색이 실패해 목록을 채우지 못했다 */
  failed?: boolean;
}

function toRestaurant(doc: KakaoPlaceDoc, pinned = false): Restaurant {
  return {
    ...doc,
    id: String(doc.id),
    name: doc.place_name,
    lat: Number(doc.y),
    lng: Number(doc.x),
    ...(pinned ? { pinned: true } : {}),
  };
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
  /** 카카오 로컬 호출. 결과를 기억하지 않는다(#176) */
  readonly kakao = new KakaoLocal();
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
        void this.loadView(roomId)
          .then((view) => {
            if (!view) return;
            // 검색을 기다리는 동안 단계가 바뀌었으면 보내지 않는다(메뉴 단계와 같다)
            if (this.roomStore.getRoom(roomId)?.stage !== 'restaurant') return;
            // 검색 실패를 방 전체에 알린 뒤 첫 성공은 방 전체로 보낸다.
            // 다시 들어온 사람에게만 가면 나머지는 빈 화면에 남는다(재리뷰 V1-2)
            const toAll = !view.failed && this.searchFailed.delete(roomId);
            eventEmitter.emit('initial-state-response', {
              roomId,
              target: toAll ? undefined : target,
              stage,
              initialState: this.serialize(roomId, view),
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
  /**
   * 화면에 줄 후보. 처음이면 서버가 한 번 검색해 후보 id 를 정하고 그 결과를 같이 준다.
   * 그 뒤에는 id 와 검색 조건(searchRef)만 준다. 이름·지도는 화면이 같은 조건으로 다시 찾는다(#176).
   * 약속 장소 식당만 남기고 주변 검색이 실패했던 방이면 이때 다시 검색해 후보를 채운다.
   */
  async loadView(roomId: string): Promise<RestaurantView | undefined> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) return undefined;
    if (!room.restaurant) {
      const first = await this.initializeView(roomId);
      if (room.restaurant === first.store) return first;
    }
    const store = room.restaurant;
    if (!store) return undefined;
    if (store.searchPending && !this.coolingDown(roomId)) {
      try {
        const list = await this.searchList(roomId);
        if (list.searched && room.restaurant === store && store.searchPending) {
          store.candidateIds = list.restaurants.map((r) => r.id);
          delete store.searchPending;
          this.lastFailAt.delete(roomId);
          // 실패를 방 전체에 알렸으니 첫 성공도 방 전체로 보낸다
          this.searchFailed.add(roomId);
          this.roomStore.bump(room);
          return { store, restaurants: list.restaurants };
        }
      } catch (error) {
        this.logger.warn(`Restaurant search retry failed: ${String(error)}`);
        this.lastFailAt.set(roomId, Date.now());
      }
    }
    return { store, restaurants: [] };
  }

  /**
   * 화면이 후보를 다시 찾을 조건: 메뉴 이름으로 약속 장소 근처(2km, 가까운 순) 음식점 검색.
   * 저장된 값(메뉴 이름·장소 참조)으로 만든다
   */
  searchRefOf(roomId: string) {
    const final = this.roomStore.getRoom(roomId)?.final;
    const query = menuSearchWord(final?.menu?.label);
    if (!query) return undefined;
    return {
      query,
      group: RESTAURANT_GROUP,
      radius: RESTAURANT_SEARCH_RADIUS_M,
      ...(final?.location?.ref ? { near: final.location.ref } : {}),
    };
  }

  /**
   * 보낼 모양. initialRestaurants 는 방금 검색한 경우에만 채운다. 비어 있고 candidateIds 가 있으면
   * 화면이 searchRef 로 다시 찾는다. 약속 장소 식당만 남은 방이면 searchPending
   */
  serialize(roomId: string, view: RestaurantView) {
    const searchRef = this.searchRefOf(roomId);
    const pinnedRef = view.store.pinnedId
      ? this.roomStore.getRoom(roomId)?.final.location?.ref
      : undefined;
    return {
      initialRestaurants: view.restaurants,
      candidateIds: view.store.candidateIds,
      ...(view.store.pinnedId ? { pinnedId: view.store.pinnedId } : {}),
      ...(pinnedRef ? { pinnedRef } : {}),
      ...(searchRef ? { searchRef } : {}),
      restaurantUserList: this.getRestaurantUserListSerialized(roomId),
      names: view.store.names ?? {},
      ...(view.store.searchPending ? { searchPending: true } : {}),
      ...(view.failed ? { searchFailed: true } : {}),
    };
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
  private readonly inflightView = new Map<string, Promise<RestaurantView>>();
  async initializeStep(roomId: string): Promise<RestaurantStore> {
    return (await this.initializeView(roomId)).store;
  }
  async initializeView(roomId: string): Promise<RestaurantView> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }
    // 같은 방의 Kakao 검색이 진행 중이면 그 결과를 같이 쓴다. 단계 진입 직후 재접속하면
    // 검색이 두 번 돌아 늦게 끝난 쪽이 후보·선택을 덮거나 실패를 방송했다(M3, followups FU-1)
    let pending = this.inflightView.get(roomId);
    if (!pending && this.coolingDown(roomId))
      throw new Error('Restaurant search is cooling down after a failure');
    if (!pending) {
      pending = this.createInitialState(roomId)
        .then((view) => {
          if (
            this.roomStore.getRoom(roomId) === room &&
            room.stage === 'restaurant' &&
            !room.restaurant
          ) {
            room.restaurant = view.store;
            this.lastFailAt.delete(roomId);
            // 재시작 뒤에도 같은 후보를 보이도록 id 를 저장한다(#75)
            this.roomStore.bump(room);
          }
          return room.restaurant === view.store || !room.restaurant
            ? view
            : { ...view, store: room.restaurant };
        })
        .catch((error: unknown) => {
          this.notifySearchFailed(roomId, room);
          throw error;
        })
        .finally(() => this.inflightView.delete(roomId));
      this.inflightView.set(roomId, pending);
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
      room.restaurant = (await this.createInitialState(roomId)).store;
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

  private async createInitialState(roomId: string): Promise<RestaurantView> {
    const list = await this.searchList(roomId);
    if (!list.searched) {
      // 약속 장소 식당은 고를 수 있게 남기고, 검색은 잠시 뒤 다시 한다(searchPending).
      // 실패 안내와 잠깐 쉬기는 검색이 아예 실패했을 때와 같다
      this.lastFailAt.set(roomId, Date.now());
      this.roomStore.getEventEmitter().emit('room-notice', {
        roomId,
        reason: 'search-failed',
        stage: 'restaurant',
        message:
          '주변 식당을 불러오지 못했어요. 약속 장소 식당은 고를 수 있고, 잠시 뒤 다시 들어오면 다시 찾아요.',
      });
    }
    const pinned = list.restaurants.find((r) => r.pinned);
    const store: RestaurantStore = {
      candidateIds: list.restaurants.map((r) => r.id),
      restaurantUserList: new Map(),
      ...(pinned ? { pinnedId: pinned.id } : {}),
      ...(list.searched ? {} : { searchPending: true }),
    };
    return { store, restaurants: list.restaurants };
  }

  /**
   * 약속 장소를 다시 찾고, 그 근처에서 메뉴로 식당을 검색한다.
   * 약속 장소가 식당이면 그 식당을 맨 앞에 둔다(pinned). 주변 검색만 실패하면 그 식당만 돌려준다(searched=false).
   * 약속 장소를 찾는 호출부터 실패했거나, 맨 앞 식당 없이 검색이 실패하면 throw.
   */
  private async searchList(
    roomId: string,
  ): Promise<{ restaurants: Restaurant[]; searched: boolean }> {
    this.kakao.timeoutMs = this.searchTimeoutMs;
    const final = this.roomStore.getRoom(roomId)?.final;
    let menuLabel = final?.menu?.label;
    if (!menuLabel) {
      this.logger.error('Menu label not found', roomId);
      menuLabel = '';
    }
    const location = final?.location;
    const base = location?.ref
      ? await this.kakao.resolve(location.ref)
      : undefined;
    // 만남 장소를 카카오에서 다시 찾지 못하면 기준점 없이 전국에서 찾게 된다. 검색 실패로 알리고 다시 시도하게 한다
    if (location?.ref && !base)
      throw new Error('Meeting place could not be found again');
    // 약속 장소로 식당을 골랐으면 그 식당을 맨 앞에 둔다. 주변 검색이 실패해도 그 식당은 고를 수 있다
    const pinned =
      location?.placeType && location.ref.placeId && base?.doc
        ? toRestaurant(base.doc, true)
        : undefined;
    let found: Restaurant[];
    try {
      const res = await this.kakao.keyword(menuSearchWord(menuLabel), {
        // 만남 장소를 알면 걸어서 갈 거리(2km) 안에서 가까운 순으로 찾는다.
        // 예전에는 반경 10km·정확도순이라 다른 구 식당이 섞이고 지도가 서울 전체로 넓어졌다.
        center: base ? { lat: base.lat, lng: base.lng } : undefined,
        radius: RESTAURANT_SEARCH_RADIUS_M,
        categoryGroupCode: RESTAURANT_GROUP,
      });
      found = res.documents.map((d) => toRestaurant(d));
    } catch (error) {
      if (!pinned) throw error;
      this.logger.warn(
        `Restaurant search failed, keeping meeting place only: ${String(error)}`,
      );
      return { restaurants: [pinned], searched: false };
    }
    return {
      restaurants: pinned
        ? [pinned, ...found.filter((r) => r.id !== pinned.id)]
        : found,
      searched: true,
    };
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

  /** 이름 칸 최대 길이 */
  static readonly NAME_MAX = 40;

  /**
   * 친구들에게 보일 식당 이름을 적는다. 후보에 없는 id 나 너무 긴 이름은 false.
   * 빈 이름은 지운다
   */
  nameRestaurant(roomId: string, restaurantId: string, raw: unknown): boolean {
    const state = this.getStepStateSync(roomId);
    if (!state || !state.candidateIds.includes(restaurantId)) return false;
    if (typeof raw !== 'string') return false;
    const name = raw.trim().replace(/\s+/g, ' ');
    if (name.length > RestaurantService.NAME_MAX) return false;
    const names = { ...(state.names ?? {}) };
    if (name) names[restaurantId] = name;
    else delete names[restaurantId];
    state.names = names;
    this.bumpVersion(roomId);
    return true;
  }

  /** 후보 카카오 id 목록 */
  getCandidateIds(roomId: string): string[] {
    return this.getStepStateSync(roomId)?.candidateIds ?? [];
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

  /**
   * 표를 가장 많이 받은 후보를 확정 식당으로 만든다(#176). 이름·좌표 대신 다시 찾을 조건을 둔다:
   * 메뉴 이름으로 약속 장소 근처를 음식점 분류로 검색해 같은 id 를 찾는다.
   * 약속 장소 식당이면 그 장소 참조를 그대로 쓴다.
   */
  calculateFinalRestaurant(roomId: string): FinalRestaurant | undefined {
    const state = this.getStepStateSync(roomId);
    if (!state) return undefined;
    const room = this.roomStore.getRoom(roomId);
    if (!room) return undefined;

    const votes = new Map<string, number>();
    state.restaurantUserList.forEach((restaurantId) => {
      votes.set(restaurantId, (votes.get(restaurantId) || 0) + 1);
    });
    const winner = Array.from(votes.entries()).reduce(
      (max, [restaurantId, votes]) =>
        votes > max[1] ? [restaurantId, votes] : max,
      ['', 0],
    )[0];
    if (!winner || !state.candidateIds.includes(winner)) return undefined;
    return finalRestaurantOf(
      room,
      winner,
      state.pinnedId === winner,
      state.names?.[winner],
    );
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

/** 확정 식당 값. 화면·Spring 이 쓰는 대체 글자와 다시 찾을 조건 */
export function finalRestaurantOf(
  room: Pick<RoomStore, 'final'>,
  id: string,
  pinned: boolean,
  /** 사람들이 직접 적은 이름. 있으면 이것을 대체 글자로 쓴다 */
  name?: string,
): FinalRestaurant {
  const location = room.final.location;
  const menu = menuSearchWord(room.final.menu?.label);
  // 이름을 비워 두면 '{메뉴} 식당'. 약속 장소 식당이어도 장소 검색어('식당' 등)를 쓰지 않는다(#188)
  if (pinned && location)
    return {
      id,
      label: name || (menu ? `${menu} 식당` : location.label),
      ref: location.ref,
      pinned: true,
    };
  return {
    id,
    label: name || (menu ? `${menu} 식당` : '식당'),
    ref: {
      placeId: id,
      placeUrl: kakaoPlaceUrl(id),
      query: menu || '식당',
      group: RESTAURANT_GROUP,
      ...(location?.ref ? { near: location.ref } : {}),
    },
  };
}
