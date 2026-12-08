import { Injectable, Logger } from '@nestjs/common';
import { BaseService } from '../../common/base.service';
import { ExcludeMenuStore, MenuCode } from '../types/exclude-menu.types';
import { InvitationStage } from 'src/domain/common/types/stage';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { MenuRecommendation } from 'src/domain/menu/types/menu.type';
import { Id } from 'src/domain/common/types';

@Injectable()
export class ExcludeMenuService extends BaseService<ExcludeMenuStore> {
  private readonly logger = new Logger(ExcludeMenuService.name);

  constructor(readonly roomStore: RoomStoreService) {
    super(roomStore);
    const emitter = this.roomStore.getEventEmitter();
    emitter.on(
      'request-final-state',
      ({ roomId, stage }: { roomId: string; stage: InvitationStage }) => {
        if (stage !== 'exclude-menu') return;
        const finalExclusions = this.calculateFinalExclusions(roomId);
        const finalState = this.roomStore.getFinalState(roomId);
        if (!finalState) return;
        finalState.excludeMenu = finalExclusions;
        emitter.emit('final-state-response', {
          roomId,
          finalState,
        });
      },
    );
    emitter.on(
      'request-initial-state',
      ({
        roomId,
        stage,
        target,
      }: {
        roomId: string;
        stage: InvitationStage;
        target?: string;
      }) => {
        if (stage !== 'exclude-menu') return;
        this.logger.log(`Initialized exclude-menu state for room ${roomId}`);
        const room = this.roomStore.getRoom(roomId);
        const recentMenu =
          room?.recentMenu ?? new Map<string, MenuRecommendation[]>();
        // 다시 들어온 사람도 자기가 뺀 메뉴를 그대로 보도록, 사람마다 '그 사람이 뺀 메뉴'를 함께 보낸다.
        // menu-exclusion-updated 와 같은 기준(뺀 사람)이다
        const exclusions = room?.excludeMenu?.userExclusions;
        const initialState = Array.from(recentMenu.keys()).map((userId) => ({
          userId,
          menuList: recentMenu.get(userId),
          excludedMenuList: Array.from(exclusions?.get(userId)?.values() ?? []),
        }));
        emitter.emit('initial-state-response', {
          roomId,
          target,
          stage: 'exclude-menu',
          initialState,
        });
      },
    );
  }

  /**
   * Step 3 상태를 가져옵니다
   */
  getStepState(roomId: string): ExcludeMenuStore | undefined {
    const room = this.roomStore.getRoom(roomId);
    if (!room || room.stage !== 'exclude-menu') return undefined;

    // Step 3 상태가 없으면 초기화
    if (!room.excludeMenu) {
      return this.initializeStep(roomId);
    }
    return room.excludeMenu;
  }

  /**
   * Step 3 상태를 업데이트합니다
   */
  updateStepState(
    roomId: string,
    updateFn: (state: ExcludeMenuStore) => void,
  ): ExcludeMenuStore {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }

    if (room.stage !== 'exclude-menu') {
      this.throwError('Room is not in Step 3', roomId);
    }

    // Step 3 상태가 없으면 초기화
    if (!room.excludeMenu) {
      room.excludeMenu = this.createInitialState();
    }

    // 상태 업데이트
    updateFn(room.excludeMenu);

    // 버전 증가
    this.bumpVersion(roomId);

    return room.excludeMenu;
  }

  /**
   * Step 3 상태를 초기화합니다
   */
  initializeStep(roomId: string): ExcludeMenuStore {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }

    const initialState = this.createInitialState();
    room.excludeMenu = initialState;

    this.logger.log(`Initialized exclude-menu state for room ${roomId}`);
    return initialState;
  }

  /**
   * 초기 상태를 생성합니다
   */
  private createInitialState(): ExcludeMenuStore {
    return {
      userExclusions: new Map(),
      maxExclusionsPerUser: 5,
    };
  }

  /**
   * 사용자의 메뉴 제외 설정을 추가합니다
   */
  addUserExclusions(
    roomId: string,
    userId: Id,
    itemId: MenuRecommendation,
  ): boolean {
    const userExclusions = this.getUserExclusions(roomId, userId);

    if (userExclusions.has(itemId.code)) {
      userExclusions.delete(itemId.code);
    } else {
      userExclusions.set(itemId.code, itemId);
    }
    // 단계 밖에서 받은 임시 Map 이면 저장하지 않는다
    if (this.getStepState(roomId)) this.bumpVersion(roomId);

    this.logger.log(
      `Added exclusion for user ${userId} in room ${roomId}: ${itemId.label}`,
    );
    return true;
  }

  /**
   * 사용자의 메뉴 제외 설정을 제거합니다
   */
  removeUserExclusions(
    roomId: string,
    userId: Id,
    exclusion: MenuRecommendation,
  ): boolean {
    const userExclusions = this.getUserExclusions(roomId, userId);
    userExclusions.delete(exclusion.code);
    if (this.getStepState(roomId)) this.bumpVersion(roomId);

    this.logger.log(
      `Removed exclusion for user ${userId} in room ${roomId}: ${exclusion.label}`,
    );
    return true;
  }
  /**
   * 사용자의 메뉴 제외 설정을 가져옵니다
   */
  getUserExclusions(
    roomId: string,
    userId: Id,
  ): Map<MenuCode, MenuRecommendation> {
    const state = this.getStepState(roomId);
    if (!state) return new Map();

    let exclusions = state.userExclusions.get(userId);
    if (!exclusions) {
      exclusions = new Map<MenuCode, MenuRecommendation>();
      state.userExclusions.set(userId, exclusions);
    }
    return exclusions;
  }

  getAllUserExclusionsSerialized(roomId: string): {
    userId: string;
    exclusions: MenuRecommendation[];
  }[] {
    const state = this.getStepState(roomId);
    if (!state) return [];
    const userExclusions = state.userExclusions;
    const serializedUserExclusions = Array.from(userExclusions.entries()).map(
      ([userId, exclusions]) => ({
        userId,
        exclusions: Array.from(exclusions.values()),
      }),
    );
    return serializedUserExclusions;
  }

  calculateFinalExclusions(roomId: string): MenuRecommendation[] {
    const state = this.getStepState(roomId);
    if (!state) return [];
    const participants = this.getParticipants(roomId);
    if (!participants) return [];
    const finalExclusions = new Map<MenuCode, MenuRecommendation>();
    for (const [userId] of participants) {
      const userExclusions = state.userExclusions.get(userId);
      if (!userExclusions) continue;
      for (const [code, exclusion] of userExclusions.entries()) {
        finalExclusions.set(code, exclusion);
      }
    }
    return Array.from(finalExclusions.values());
  }
}
