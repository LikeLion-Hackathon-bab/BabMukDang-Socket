import type { PlaceRef } from 'src/domain/common/place-ref';
import { Injectable, Logger } from '@nestjs/common';
import { BaseService } from '../../common/base.service';
import { MenuRecommendation, MenuStore } from '../types/menu.type';
import { InvitationStage } from 'src/domain/common/types/stage';
import { AnnouncementStage } from 'src/domain/common/types/stage';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { readRecommendations } from '../dto/menu-recommendation.dto';
import {
  buildMenuBallot,
  MENU_BALLOT_SIZE,
  MENU_PICK_LIMIT,
  MENU_RECOMMEND_TOP_K,
} from './menu-candidates';
import { placeMenus } from '../data/place-menu';
import { isBreakfastAt, parseMeetingMs } from '../data/breakfast-heavy';
import { toKstOffsetDateTime } from 'src/domain/room/services/meeting-time';

@Injectable()
export class MenuService extends BaseService<MenuStore> {
  private readonly logger = new Logger(MenuService.name);
  /** 방별 진행 중인 초기화 */
  private readonly inflight = new Map<string, Promise<MenuStore>>();
  /** 새 메뉴를 섞는 무작위 값. 시험에서 시드 있는 함수로 바꿔 메뉴판을 다시 만들 수 있게 한다 */
  random: () => number = Math.random;
  /** 지금 시각(ms). 약속 시각을 모를 때 아침 메뉴판인지 정한다. 시험에서 바꿀 수 있다 */
  now: () => number = Date.now;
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
   * 메뉴판을 맞출 약속 시각(ms). 공고방은 meetingAt, 초대방은 앞 단계에서 정한 날짜·시간.
   * 아직 모르면 지금 시각. 시험에서 now 를 바꿀 수 있게 this.now 를 쓴다
   */
  private meetingTimeMs(roomId: string): number {
    const room = this.roomStore.getRoom(roomId);
    const final = this.roomStore.getFinalState(roomId);
    for (const iso of [
      room?.meetingAt,
      toKstOffsetDateTime(final?.date, final?.time),
    ]) {
      const ms = parseMeetingMs(iso);
      if (Number.isFinite(ms)) return ms;
    }
    return this.now();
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
    // 약속 시각이 아침이면 치킨·족발 같은 무거운 메뉴를 뒤로 보낸다. 약속 시각을 모르면 지금 시각으로 본다
    const breakfast = isBreakfastAt(this.meetingTimeMs(roomId));
    let availableMenus = buildMenuBallot(
      menus,
      [...excluded, ...shown],
      undefined,
      tastes,
      placeFirst,
      [],
      this.random,
      breakfast,
    );
    if (shown.length > 0 && availableMenus.length < MENU_BALLOT_SIZE) {
      const refill = buildMenuBallot(
        [...menus, ...shown],
        [...excluded, ...availableMenus],
        MENU_BALLOT_SIZE - availableMenus.length,
        tastes,
        placeFirst,
        availableMenus,
        this.random,
        breakfast,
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
      const res = await fetch(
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
      );
      // 실패 응답 본문(오류 JSON·HTML)을 추천으로 읽지 않는다. 빈 배열이면 기본 메뉴로 채운다
      if (!res.ok) {
        this.logger.error(`Menu recommendation failed (${res.status})`);
        return [];
      }
      return readRecommendations(await res.json());
    } catch (error) {
      this.logger.error(`Error getting menu recommendation: ${String(error)}`);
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
}
