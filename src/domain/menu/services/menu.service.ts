import type { PlaceRef } from 'src/domain/common/place-ref';
import { Injectable, Logger } from '@nestjs/common';
import { BaseService } from '../../common/base.service';
import { MenuRecommendation, MenuStore } from '../types/menu.type';
import { InvitationStage } from 'src/domain/common/types/stage';
import { AnnouncementStage } from 'src/domain/common/types/stage';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { MenuRecommendationResponseDto } from '../dto/menu-recommendation.dto';
import {
  buildMenuBallot,
  MENU_BALLOT_SIZE,
  MENU_PICK_LIMIT,
  MENU_RECOMMEND_TOP_K,
} from './menu-candidates';
import { placeMenus } from '../data/place-menu';

@Injectable()
export class MenuService extends BaseService<MenuStore> {
  private readonly logger = new Logger(MenuService.name);
  /** 방별 진행 중인 초기화 */
  private readonly inflight = new Map<string, Promise<MenuStore>>();
  /** AI 추천 시간 제한. 넘으면 기본 메뉴로 메뉴판을 만든다(재리뷰 V1-4) */
  recommendTimeoutMs = 5000;

  constructor(readonly roomStore: RoomStoreService) {
    super(roomStore);

    const emitter = this.roomStore.getEventEmitter();
    emitter.on(
      'request-final-state',
      ({
        roomId,
        stage,
      }: {
        roomId: string;
        stage: AnnouncementStage | InvitationStage;
      }) => {
        if (stage !== 'menu') return;
        const finalMenu = this.calculateFinalMenu(roomId);
        const finalState = this.roomStore.getFinalState(roomId);
        if (!finalState) return;
        finalState.menu = finalMenu;
        emitter.emit('final-state-response', {
          roomId,
          finalState,
        });
      },
    );
    // 리스너가 async 면 EventEmitter 는 Promise 를 버린다. 거부되면 처리되지 않은 거부로 프로세스가 죽을 수 있어 직접 잡는다
    emitter.on(
      'request-initial-state',
      (payload: {
        roomId: string;
        stage: InvitationStage;
        target?: string;
      }) => {
        this.sendInitialState(payload).catch((err: unknown) =>
          this.logger.error(
            `Failed to send menu initial state for room ${payload.roomId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      },
    );
  }

  private async sendInitialState({
    roomId,
    stage,
    target,
  }: {
    roomId: string;
    stage: InvitationStage;
    target?: string;
  }): Promise<void> {
    if (stage !== 'menu') return;
    const state = await this.getStepState(roomId);
    // 추천을 기다리는 동안 단계가 바뀌었으면 메뉴판을 보내지 않는다(재리뷰 V1-4)
    if (this.roomStore.getRoom(roomId)?.stage !== 'menu') return;
    this.logger.log(`Initialized menu state for room ${roomId}`);
    this.roomStore.getEventEmitter().emit('initial-state-response', {
      roomId,
      target,
      stage: 'menu',
      initialState: {
        availableMenus: state?.availableMenus || [],
        menuPerUserSelections: this.getAllUserSelectionsSerialized(roomId),
        // 남은 다시 추천받기 횟수. 0이면 화면이 버튼을 숨긴다(#155)
        rerollsLeft: this.roomStore.menuRerollsLeft(roomId),
        // 약속 장소가 식당이면 이름과 식당 종류. 화면이 "OO(초밥·롤)에 맞춘 메뉴" 안내를 띄운다
        place: this.placeOf(roomId),
        // 참여자 중 알레르기를 등록한 사람이 있으면 true. 화면이 "알레르기를 짐작해 걸렀어요" 안내를 띄운다(누군지는 안 보냄)
        allergyFiltered: this.hasAllergy(roomId),
      },
    });
  }

  private hasAllergy(roomId: string): boolean {
    const room = this.roomStore.getRoom(roomId);
    return Array.from(room?.participants.keys() ?? []).some((uid) => {
      const t = room?.tastes?.get(uid);
      return (
        (t?.allergies ?? []).length > 0 || (t?.customAllergies ?? []).length > 0
      );
    });
  }
  /**
   * 약속 장소가 종류를 아는 식당이면 {ref, placeLabel, label}. 아니면 undefined.
   * 식당 이름은 화면이 ref 로 찾는다(#176). placeLabel 은 못 찾았을 때 보일 글자
   */
  private placeOf(
    roomId: string,
  ): { ref: PlaceRef; placeLabel: string; label: string } | undefined {
    const location = this.roomStore.getFinalState(roomId)?.location;
    if (!location?.placeType || placeMenus(location.placeType.key).length === 0)
      return undefined;
    return {
      ref: location.ref,
      placeLabel: location.label,
      label: location.placeType.label,
    };
  }

  /**
   * 상태를 가져옵니다
   */
  async getStepState(roomId: string): Promise<MenuStore | undefined> {
    const room = this.roomStore.getRoom(roomId);
    if (!room || room.stage !== 'menu') return undefined;
    if (!room.menu) await this.initializeStep(roomId);
    return room.menu;
  }

  getStepStateSync(roomId: string): MenuStore | undefined {
    const room = this.roomStore.getRoom(roomId);
    if (!room || room.stage !== 'menu') return undefined;

    return room.menu;
  }
  /**
   * 상태를 업데이트합니다
   */
  async updateStepState(
    roomId: string,
    updateFn: (state: MenuStore) => void,
  ): Promise<MenuStore> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }

    if (room.stage !== 'menu') {
      this.throwError('Room is not in Step 4', roomId);
    }

    // Step 4 상태가 없으면 초기화(진행 중인 초기화가 있으면 그 결과를 같이 쓴다)
    if (!room.menu) await this.initializeStep(roomId);
    if (!room.menu) this.throwError('Menu state not initialized', roomId);

    // 상태 업데이트
    updateFn(room.menu);

    // 버전 증가
    this.bumpVersion(roomId);

    return room.menu;
  }

  /**
   * 단계 전환을 검증합니다
   */
  validateTransition(
    roomId: string,
    fromStage: AnnouncementStage | InvitationStage,
    toStage: AnnouncementStage | InvitationStage,
  ): boolean {
    if (fromStage !== 'menu') return false;
    if (toStage !== 'restaurant') return false;

    // 상태 검증
    const state = this.getStepStateSync(roomId);
    if (!state) return false;

    // 최소 메뉴 수 확인
    if (state.availableMenus.length < 1) {
      return false;
    }

    return true;
  }

  /**
   * 상태를 초기화합니다
   */
  async initializeStep(roomId: string): Promise<MenuStore> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }

    // 같은 방의 초기화(AI 추천 호출)가 진행 중이면 그 Promise 를 같이 기다린다.
    // 재접속이 두 번째 초기화를 시작해 메뉴판을 덮고 선택을 비우던 문제(후속 리뷰 FU-1)
    let pending = this.inflight.get(roomId);
    if (!pending) {
      pending = this.createInitialState(roomId)
        .then((initialState) => {
          // 기다리는 동안 방이 바뀌었거나(해산·재시드) 이미 채워졌으면 덮지 않는다
          if (
            this.roomStore.getRoom(roomId) === room &&
            room.stage === 'menu' &&
            !room.menu
          ) {
            room.menu = initialState;
            // 재시작 뒤 추천을 다시 받아 메뉴판이 바뀌지 않게 저장한다(#75)
            this.roomStore.bump(room);
            this.logger.log(`Initialized menu state for room ${roomId}`);
          }
          return room.menu ?? initialState;
        })
        .finally(() => this.inflight.delete(roomId));
      this.inflight.set(roomId, pending);
    }
    return pending;
  }

  /**
   * 상태를 리셋합니다
   */
  async resetStep(roomId: string): Promise<void> {
    const room = this.roomStore.getRoom(roomId);
    if (room && room.menu) {
      room.menu = await this.createInitialState(roomId);
      this.bumpVersion(roomId);
      this.logger.log(`Reset menu state for room ${roomId}`);
    }
  }

  /**
   * 상태가 유효한지 검증합니다
   */
  validateStepState(roomId: string): boolean {
    const state = this.getStepStateSync(roomId);
    if (!state) return false;

    // 기본 유효성 검사
    if (state.maxMenusPerUser < 1) return false;

    // 사용자별 선택 수가 최대 제한을 초과하지 않는지 확인
    for (const selections of state.menuPerUserSelections.values()) {
      if (selections.size > state.maxMenusPerUser) {
        return false;
      }
    }

    return true;
  }

  /**
   * 비즈니스 로직을 검증합니다
   */
  validateBusinessRules(roomId: string, action: string, payload: any): boolean {
    switch (action) {
      case 'ADD_MENU':
        return this.validateAddMenu(roomId, payload);
      case 'REMOVE_MENU':
        return this.validateRemoveMenu(roomId, payload);
      case 'SELECT_MENU':
        return this.validateSelectMenu(roomId, payload);
      case 'SET_FINAL_MENU':
        return this.validateSetFinalMenu(roomId, payload);
      default:
        return false;
    }
  }

  /**
   * 메뉴 추가를 검증합니다
   */
  private validateAddMenu(roomId: string, payload: any): boolean {
    if (!payload.name || typeof payload.name !== 'string') return false;
    if (!payload.category || typeof payload.category !== 'string') return false;
    if (payload.price && typeof payload.price !== 'number') return false;
    if (payload.price && payload.price < 0) return false;

    return true;
  }

  /**
   * 메뉴 제거를 검증합니다
   */
  private validateRemoveMenu(roomId: string, payload: any): boolean {
    if (!payload.menuId || typeof payload.menuId !== 'string') return false;

    const state = this.getStepStateSync(roomId);
    if (!state) return false;

    // 메뉴가 존재하는지 확인
    if (!state.availableMenus.some((menu) => menu.code === payload.menuId))
      return false;

    return true;
  }

  /**
   * 메뉴 선택을 검증합니다
   */
  private validateSelectMenu(roomId: string, payload: any): boolean {
    if (!payload.menuId || typeof payload.menuId !== 'string') return false;
    if (!payload.userId || typeof payload.userId !== 'string') return false;

    const state = this.getStepStateSync(roomId);
    if (!state) return false;

    // 메뉴가 존재하는지 확인
    if (!state.availableMenus.some((menu) => menu.code === payload.menuId))
      return false;

    // 사용자가 방에 있는지 확인
    if (!this.isUserInRoom(roomId, payload.userId)) return false;
    return true;
  }

  /**
   * 최종 메뉴 설정을 검증합니다
   */
  private validateSetFinalMenu(roomId: string, payload: any): boolean {
    if (!payload.menuId || typeof payload.menuId !== 'string') return false;

    const state = this.getStepStateSync(roomId);
    if (!state) return false;

    // 메뉴가 존재하는지 확인
    if (!state.availableMenus.some((menu) => menu.code === payload.menuId))
      return false;

    return true;
  }

  /**
   * 초기 상태를 생성합니다
   */
  private async createInitialState(roomId: string): Promise<MenuStore> {
    const menus = await this.getMenuRecommendation(roomId);
    // 음식이 아닌 분류·이름 없는 코드를 빼고, 모자라면 다음 추천·기본 메뉴로 채운다
    // 지금 방에 남은 참여자의 취향만 쓴다(알레르기 메뉴는 빼고, 좋아하는 종류는 위로)
    const room = this.roomStore.getRoom(roomId);
    const tastes = Array.from(room?.participants.keys() ?? [])
      .map((uid) => room?.tastes?.get(uid))
      .filter((t): t is NonNullable<typeof t> => !!t);
    const excluded = this.roomStore.getFinalState(roomId)?.excludeMenu ?? [];
    // 다시 추천받기면 앞에 보인 메뉴를 빼고 만든다. 모자라면 앞의 메뉴로 채운다(#155)
    const shown = room?.menuShown ?? [];
    // 약속 장소가 식당이면 그 식당 종류에 맞는 메뉴를 먼저 올린다(식당이 아니면 빈 목록)
    const placeFirst = placeMenus(
      this.roomStore.getFinalState(roomId)?.location?.placeType?.key,
    );
    let availableMenus = buildMenuBallot(
      menus,
      [...excluded, ...shown],
      undefined,
      tastes,
      placeFirst,
    );
    if (shown.length > 0 && availableMenus.length < MENU_BALLOT_SIZE) {
      const refill = buildMenuBallot(
        [...menus, ...shown],
        [...excluded, ...availableMenus],
        MENU_BALLOT_SIZE - availableMenus.length,
        tastes,
        placeFirst,
        availableMenus,
      );
      availableMenus = [...availableMenus, ...refill];
    }
    return {
      availableMenus,
      menuPerUserSelections: new Map(),
      maxMenusPerUser: MENU_PICK_LIMIT,
      selectionDeadline: undefined,
    };
  }

  /**
   * 메뉴를 추가합니다
   */
  // addMenu(roomId: string, menu: MenuOption): boolean {
  //   if (!this.validateAddMenu(roomId, menu)) {
  //     return false;
  //   }

  //   this.updateStepState(roomId, (state) => {
  //     state.availableMenus.add(menu);
  //   });

  //   this.logger.log(
  //     `Added menu ${menu.menuCategoryId} (${menu.menuName}) to room ${roomId}`,
  //   );
  //   return true;
  // }

  /**
   * 메뉴를 제거합니다
   */
  // removeMenu(roomId: string, menuId: string): boolean {
  //   if (!this.validateRemoveMenu(roomId, { menuId })) {
  //     return false;
  //   }

  //   this.updateStepState(roomId, (state) => {
  //     state.availableMenus.delete(menuId);

  //     // 사용자 선택에서도 제거
  //     for (const [userId, selections] of state.userSelections.entries()) {
  //       selections.delete(menuId);
  //       state.userSelections.set(userId, selections);
  //     }

  //     // 최종 선택된 메뉴였다면 선택 해제
  //     if (state.finalSelection === menuId) {
  //       state.finalSelection = undefined;
  //     }
  //   });

  //   this.logger.log(`Removed menu ${menuId} from room ${roomId}`);
  //   return true;
  // }

  /** 이 사람이 지금 고른 메뉴 수 */
  countUserPicks(roomId: string, userId: string): number {
    const state = this.getStepStateSync(roomId);
    if (!state) return 0;
    let n = 0;
    for (const users of state.menuPerUserSelections.values())
      if (users.has(userId)) n++;
    return n;
  }

  /**
   * 이 선택이 한 사람 상한(maxMenusPerUser)을 넘는가. 이미 고른 메뉴를 다시 누르는 것(취소)은 늘 된다
   */
  exceedsPickLimit(roomId: string, userId: string, menuId: string): boolean {
    const state = this.getStepStateSync(roomId);
    if (!state) return false;
    if (state.menuPerUserSelections.get(menuId)?.has(userId)) return false;
    return this.countUserPicks(roomId, userId) >= state.maxMenusPerUser;
  }

  /**
   * 메뉴를 선택/해제합니다
   */
  selectMenu(roomId: string, userId: string, menuId: string): boolean {
    // if (!this.validateSelectMenu(roomId, { menuId, userId })) {
    //   return false;
    // }
    const state = this.getStepStateSync(roomId);
    if (!state) return false;
    // 상한을 넘는 새 선택은 받지 않는다(취소는 된다). 거절 안내는 gateway 가 보낸다
    if (this.exceedsPickLimit(roomId, userId, menuId)) return false;
    let userSelections = state.menuPerUserSelections.get(menuId);
    if (!userSelections) {
      userSelections = state.menuPerUserSelections
        .set(menuId, new Set())
        .get(menuId)!;
    }

    if (userSelections.has(userId)) {
      userSelections.delete(userId);
    } else {
      userSelections.add(userId);
    }
    // 상태를 직접 바꿨으니 스냅샷에도 남긴다(재시작 뒤 선택 유지, #75)
    this.bumpVersion(roomId);
    this.logger.log(`User ${userId} selected menu ${menuId} in room ${roomId}`);
    return true;
  }

  /**
   * 메뉴 목록을 가져옵니다
   */
  getMenus(roomId: string): MenuRecommendation[] {
    const state = this.getStepStateSync(roomId);
    return state ? state.availableMenus : [];
  }
  /**
   * 사용자의 메뉴 선택을 가져옵니다
   */
  getUserSelections(roomId: string, userId: string): string[] {
    const state = this.getStepStateSync(roomId);
    if (!state) return [];

    const selections = state.menuPerUserSelections.get(userId);
    return selections ? Array.from(selections) : [];
  }

  /**
   * 모든 사용자의 메뉴 선택을 가져옵니다
   */
  getAllUserSelections(roomId: string): Map<string, Set<string>> {
    const state = this.getStepStateSync(roomId);
    if (!state) return new Map();

    return state.menuPerUserSelections;
  }

  getAllUserSelectionsSerialized(roomId: string): {
    menuId: string;
    selectedUsers: string[];
  }[] {
    const state = this.getStepStateSync(roomId);
    if (!state) return [];
    const userSelections = state.menuPerUserSelections;
    const serializedUserSelections = Array.from(userSelections.entries()).map(
      ([menuId, selectedUsers]) => ({
        menuId,
        selectedUsers: Array.from(selectedUsers),
      }),
    );
    return serializedUserSelections;
  }

  async getMenuRecommendation(roomId: string): Promise<MenuRecommendation[]> {
    const participants = this.roomStore.getParticipants(roomId);
    if (participants.size === 0) return [];
    const excludeMenus = this.roomStore.getFinalState(roomId)?.excludeMenu;
    try {
      const response = (await fetch(
        `${process.env.FOOD_RECOMMEND_SERVER}/v1/recommend`,
        {
          method: 'POST',
          body: JSON.stringify({
            user_ids: Array.from(participants.keys()),
            exclude_menus: excludeMenus,
            top_k: MENU_RECOMMEND_TOP_K,
          }),
          headers: {
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(this.recommendTimeoutMs),
        },
      ).then((res) => res.json())) as MenuRecommendationResponseDto;
      return response.recommendations ?? [];
    } catch (error) {
      this.logger.error(`Error getting menu recommendation: ${error}`);
      return [];
    }
  }

  calculateFinalMenu(roomId: string): MenuRecommendation | undefined {
    const state = this.getStepStateSync(roomId);
    if (!state) return undefined;
    const room = this.roomStore.getRoom(roomId);
    if (!room) return undefined;
    let finalMenu: MenuRecommendation | undefined;
    let maxVotes = 0;
    state.availableMenus.forEach((menu) => {
      const votes = state.menuPerUserSelections.get(menu.label);
      if (votes && votes.size > maxVotes) {
        maxVotes = votes.size;
        finalMenu = menu;
      }
    });
    return finalMenu;
  }

  /**
   * 모든 참여자가 메뉴 선택을 완료했는지 확인합니다
   */
  // allUsersCompletedSelection(roomId: string): boolean {
  //   const state = this.getStepState(roomId);
  //   if (!state) return false;

  //   const participants = this.getParticipants(roomId);
  //   if (!participants) return false;

  //   for (const [userId] of participants) {
  //     const selections = state.userSelections.get(userId);
  //     if (!selections || selections.size === 0) {
  //       return false;
  //     }
  //   }

  //   return true;
  // }
}
