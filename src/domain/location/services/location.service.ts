import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { BaseService } from '../../common/base.service';
import { Id } from 'src/domain/common/types';
import { LocationCandidate, LocationStore } from '../types/location.type';
import {
  AnnouncementStage,
  InvitationStage,
} from 'src/domain/common/types/stage';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { placeTypeOf } from 'src/domain/menu/data/place-menu';
import { isPoint, isSamePlaceRef, PlaceRef } from 'src/domain/common/place-ref';

/**
 * 장소 검색 결과가 식당·카페면 우리 식당 종류(key·label)를 돌려준다. 아니면 undefined.
 * 카카오 분류 원문(category_name)은 여기서 종류 key 로 바꾸고 저장하지 않는다.
 * 카카오 장소 id 가 없는 값(지도에서 찍은 점)은 식당으로 보지 않는다.
 */
export function placeTypeOfPayload(
  payload: unknown,
  ref: PlaceRef,
): LocationCandidate['placeType'] {
  if (!ref.placeId || !payload || typeof payload !== 'object') return undefined;
  const p = payload as Record<string, unknown>;
  const categoryName =
    typeof p.categoryName === 'string' && p.categoryName.length <= 100
      ? p.categoryName
      : undefined;
  const groupCode =
    typeof p.categoryGroupCode === 'string' && p.categoryGroupCode.length <= 10
      ? p.categoryGroupCode
      : undefined;
  return placeTypeOf(categoryName, groupCode);
}

/** 지도에서 찍은 곳의 대체 글자 */
export const POINT_LABEL = '지도에서 고른 위치';

/** 검색어가 '식당'·'맛집'처럼 어느 곳인지 알 수 없는 말일 때 쓰는 대체 글자(V-06) */
export const GENERIC_PLACE_LABEL = '약속 장소';

// 낱말 하나하나가 모두 이 목록에 있으면 어느 곳인지 알 수 없는 검색어로 본다('근처 맛집', '식당 추천' 등)
const GENERIC_WORDS = new Set([
  '식당',
  '음식점',
  '맛집',
  '밥집',
  '레스토랑',
  '카페',
  '커피',
  '술집',
  '주점',
  '분식',
  '가게',
  '근처',
  '주변',
  '여기',
  '장소',
  '아무데나',
  '아무거나',
  '추천',
  '밥',
  '점심',
  '저녁',
  '아침',
  'restaurant',
  'cafe',
  'food',
]);

/** 어느 곳인지 알 수 없는 검색어인지('식당', '근처 맛집' 등) */
export function isGenericPlaceQuery(query: string | undefined): boolean {
  const words = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => GENERIC_WORDS.has(w));
}

/**
 * 장소 참조로 보일 글자: 사용자가 친 검색어, 점이면 '지도에서 고른 위치'.
 * 검색어가 '식당'처럼 어느 곳인지 알 수 없으면 공고 작성자가 적은 만날 곳 근처, 없으면 '약속 장소'(V-06).
 * 카카오 장소 이름은 저장하지 않으므로 쓰지 않는다.
 */
export const labelOfRef = (ref: PlaceRef, area?: string): string => {
  if (isPoint(ref)) return POINT_LABEL;
  const query = ref.query?.trim();
  if (!query) return POINT_LABEL;
  if (!isGenericPlaceQuery(query)) return query;
  const near = area?.trim();
  return near && !isGenericPlaceQuery(near)
    ? `${near} 근처`
    : GENERIC_PLACE_LABEL;
};

@Injectable()
export class LocationService extends BaseService<LocationStore> {
  private readonly logger = new Logger(LocationService.name);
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
        if (stage !== 'location-vote') return;
        const finalLocation = this.calculateFinalLocation(roomId);
        const finalState = this.roomStore.getFinalState(roomId);
        if (!finalState) return;
        finalState.location = finalLocation;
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
        if (stage !== 'location') return;
        this.logger.log(`Initialized location state for room ${roomId}`);
        emitter.emit('initial-state-response', {
          roomId,
          target,
          stage: 'location',
          initialState: this.serializeLocationStore(
            this.getStepState(roomId) ?? this.createInitialState(),
          ),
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
        if (stage !== 'location-vote') return;
        this.logger.log(`Initialized location vote state for room ${roomId}`);
        emitter.emit('initial-state-response', {
          roomId,
          target,
          stage: 'location-vote',
          initialState: this.serializeLocationStore(
            this.getStepState(roomId) ?? this.createInitialState(),
          ),
        });
      },
    );
  }
  /**
   * Step 2 상태를 가져옵니다
   */
  getStepState(roomId: string): LocationStore | undefined {
    const room = this.roomStore.getRoom(roomId);
    if (!room || room.location === undefined) return undefined;

    // Step 2 상태가 없으면 초기화
    if (!room.location) {
      return this.initializeStep(roomId);
    }

    return room.location;
  }

  /**
   * Step 2 상태를 업데이트합니다
   */
  updateStepState(
    roomId: string,
    updateFn: (state: LocationStore) => void,
  ): LocationStore {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }

    // Step 2 상태가 없으면 초기화
    if (room.location === undefined) {
      room.location = this.createInitialState();
    }

    // 상태 업데이트
    updateFn(room.location);
    // 버전 증가
    this.bumpVersion(roomId);

    return room.location;
  }

  /**
   * 단계 전환을 검증합니다
   */
  validateTransition(
    roomId: string,
    fromStage: AnnouncementStage | InvitationStage,
    toStage: AnnouncementStage | InvitationStage,
  ): boolean {
    if (fromStage !== 'location') return false;
    if (toStage !== 'location-vote') return false;

    // Step 2에서 Step 3로 전환하기 위한 조건 검증
    const state = this.getStepState(roomId);
    if (!state) return false;

    // 최소 후보 수 확인
    if (state.candidates.size < 1) {
      return false;
    }

    return true;
  }

  /**
   * Step 2 상태를 초기화합니다
   */
  initializeStep(roomId: string): LocationStore {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.throwError('Room not found', roomId);
    }

    const initialState = this.createInitialState();
    room.location = initialState;

    this.logger.log(`Initialized Step 2 state for room ${roomId}`);
    return initialState;
  }

  /**
   * Step 2 상태를 리셋합니다
   */
  resetStep(roomId: string): void {
    const room = this.roomStore.getRoom(roomId);
    if (room && room.location) {
      room.location = this.createInitialState();
      this.bumpVersion(roomId);
      this.logger.log(`Reset Step 2 state for room ${roomId}`);
    }
  }

  /**
   * Step 2 상태가 유효한지 검증합니다
   */
  validateStepState(roomId: string): boolean {
    const state = this.getStepState(roomId);
    if (!state) return false;

    // 기본 유효성 검사
    if (state.maxCandidates < 1 || state.maxCandidates > 50) return false;

    // 후보 수와 최대 후보 수 검사
    if (state.candidates.size > state.maxCandidates) return false;

    return true;
  }

  /**
   * Step 2 비즈니스 로직을 검증합니다
   */
  validateBusinessRules(roomId: string, action: string, payload: any): boolean {
    switch (action) {
      case 'ADD_CANDIDATE':
        return this.validateAddCandidate(roomId, payload);
      case 'REMOVE_CANDIDATE':
        return this.validateRemoveCandidate(roomId, payload);
      case 'VOTE_CANDIDATE':
        return this.validateVoteCandidate(roomId, payload);
      case 'SELECT_CANDIDATE':
        return this.validateSelectCandidate(roomId, payload);
      default:
        return false;
    }
  }

  /**
   * 후보 추가를 검증합니다
   */
  private validateAddCandidate(roomId: string, payload: any): boolean {
    if (!payload?.ref || typeof payload.ref !== 'object') return false;

    const state = this.getStepState(roomId);
    if (!state) return false;

    // 최대 후보 수 확인
    if (state.candidates.size >= state.maxCandidates) return false;

    return true;
  }

  /**
   * 후보 제거를 검증합니다
   */
  private validateRemoveCandidate(roomId: string, payload: any): boolean {
    if (!payload.candidateId || typeof payload.candidateId !== 'string')
      return false;

    const state = this.getStepState(roomId);
    if (!state) return false;

    // 후보가 존재하는지 확인
    if (!state.candidates.has(payload.candidateId)) return false;

    return true;
  }

  /**
   * 후보 투표를 검증합니다
   */
  private validateVoteCandidate(roomId: string, payload: any): boolean {
    if (!payload.candidateId || typeof payload.candidateId !== 'string')
      return false;
    if (!payload.userId || typeof payload.userId !== 'string') return false;

    const state = this.getStepState(roomId);
    if (!state) return false;

    // 후보가 존재하는지 확인
    if (!state.candidates.has(payload.candidateId)) return false;

    // 사용자가 방에 있는지 확인
    if (!this.isUserInRoom(roomId, payload.userId)) return false;

    return true;
  }

  /**
   * 후보 선택을 검증합니다
   */
  private validateSelectCandidate(roomId: string, payload: any): boolean {
    if (!payload.candidateId || typeof payload.candidateId !== 'string')
      return false;

    const state = this.getStepState(roomId);
    if (!state) return false;

    // 후보가 존재하는지 확인
    if (!state.candidates.has(payload.candidateId)) return false;

    return true;
  }

  // Set 은 JSON 에서 {} 가 되므로 후보 id 별 userId 배열로 보낸다 (contracts/socket-followups.md)
  private serializeLocationStore(store: LocationStore): {
    candidates: (LocationCandidate & { selectedUsers: Id[] })[];
    votes: Record<Id, Id[]>;
    voteState: Record<Id, Id[]>;
    maxCandidates: number;
  } {
    const votes = this.votesRecord(store);
    return {
      candidates: this.withVoters(store),
      votes,
      // location-vote-updated 와 같은 이름·모양 (Client #66 이 읽음)
      voteState: votes,
      maxCandidates: store.maxCandidates,
    };
  }

  private votesRecord(store: LocationStore | undefined): Record<Id, Id[]> {
    return Object.fromEntries(
      Array.from(store?.votes.entries() ?? []).map(([id, users]) => [
        id,
        Array.from(users),
      ]),
    );
  }

  private withVoters(
    store: LocationStore | undefined,
  ): (LocationCandidate & { selectedUsers: Id[] })[] {
    return Array.from(store?.candidates.values() ?? []).map((c) => ({
      ...c,
      selectedUsers: Array.from(store?.votes.get(c.id) ?? []),
    }));
  }

  /** 투표 화면용: 후보마다 고른 사람 목록을 붙인다 */
  getCandidatesWithVoters(
    roomId: string,
  ): (LocationCandidate & { selectedUsers: Id[] })[] {
    return this.withVoters(this.getStepState(roomId));
  }

  /**
   * 초기 상태를 생성합니다
   */
  private createInitialState(): LocationStore {
    return {
      candidates: new Map<Id, LocationCandidate>(),
      votes: new Map<Id, Set<Id>>(),
      maxCandidates: 20,
    };
  }

  /**
   * 후보를 추가합니다
   */
  addCandidate({
    roomId,
    ref,
    userId,
    placeType,
  }: {
    roomId: string;
    ref: PlaceRef;
    userId: string;
    placeType?: LocationCandidate['placeType'];
  }): {
    replaced?: LocationCandidate;
    duplicateOf?: LocationCandidate;
  } {
    const state = this.getStepState(roomId);
    let replaced: LocationCandidate | undefined;

    // 이미 있는 장소면 새 후보를 만들지 않는다. 같은 장소가 두 줄로 나뉘어 표가 갈리던 문제(#153)
    // 같은 카카오 장소 id, 또는 지도에서 30m 안을 찍은 점끼리 같은 장소로 본다
    const duplicateOf = state
      ? Array.from(state.candidates.values()).find((c) =>
          isSamePlaceRef(c.ref, ref),
        )
      : undefined;
    if (duplicateOf) return { duplicateOf };

    // 동일한 userId가 이미 후보를 2개 추가했다면, 가장 새로운 후보를 삭제하고 새로 들어온 후보로 대체
    if (state) {
      const userCandidates = Array.from(state.candidates.entries()).filter(
        ([, candidate]: [string, any]) => candidate.userId === userId,
      );

      if (userCandidates.length >= 2) {
        // 가장 새로운 후보를 찾기
        const [newestCandidateId, newest] =
          userCandidates[userCandidates.length - 1];
        replaced = newest;
        state.candidates.delete(newestCandidateId);
        state.votes.delete(newestCandidateId);
      }
    }
    // 같은 ms 에 여러 명이 추가해도 덮어쓰지 않도록 고유 id (문자열 계약 유지)
    let candidateId = Date.now().toString();
    while (state?.candidates.has(candidateId))
      candidateId = `${Date.now()}-${randomUUID().slice(0, 8)}`;

    const candidate: LocationCandidate & { userId: string } = {
      id: candidateId,
      userId,
      label: labelOfRef(ref, this.roomStore.getRoom(roomId)?.locationInitial),
      ref,
      ...(placeType ? { placeType } : {}),
    };
    this.updateStepState(roomId, (state) => {
      state.candidates.set(candidateId, candidate);
      state.votes.set(candidateId, new Set<Id>());
    });

    this.logger.log(
      `Added candidate ${candidateId} (${candidate.label}) to room ${roomId}`,
    );
    return { replaced };
  }

  /**
   * 후보를 제거합니다
   */
  removeCandidate(roomId: string, candidateId: Id): boolean {
    if (!this.validateRemoveCandidate(roomId, { candidateId })) {
      return false;
    }

    this.updateStepState(roomId, (state) => {
      state.candidates.delete(candidateId);
      state.votes.delete(candidateId);
    });

    this.logger.log(`Removed candidate ${candidateId} from room ${roomId}`);
    return true;
  }

  /**
   * 유저가 투표했던 후보를 삭제하고, 다시 투표합니다
   */
  voteCandidate(roomId: string, candidateId: Id, userId: Id): boolean {
    // if (!this.validateVoteCandidate(roomId, { candidateId, userId })) {
    //   return false;
    // }

    // 현재 투표한 후보를 삭제합니다
    this.unvoteCandidate(roomId, userId);
    this.updateStepState(roomId, (state) => {
      state.votes.get(candidateId)?.add(userId);
    });

    this.logger.log(
      `User ${userId} voted for candidate ${candidateId} in room ${roomId}`,
    );
    return true;
  }

  /**
   * 후보 투표를 취소합니다
   */
  unvoteCandidate(roomId: string, userId: Id): boolean {
    const state = this.getStepState(roomId);
    if (!state) return false;

    state.votes.forEach((userSet) => {
      if (userSet.has(userId)) {
        userSet.delete(userId);
      }
    });

    this.logger.log(`Unselected candidate in room ${roomId}`);
    return true;
  }

  /**
   * 후보 목록을 가져옵니다
   */
  getCandidates(roomId: string): LocationCandidate[] {
    const state = this.getStepState(roomId);
    return state ? Array.from(state.candidates.values()) : [];
  }

  /**
   * 특정 후보를 가져옵니다
   */
  getCandidate(roomId: string, candidateId: Id): LocationCandidate | undefined {
    const state = this.getStepState(roomId);
    return state?.candidates.get(candidateId);
  }

  /**
   * 후보의 투표 수를 가져옵니다
   */
  getCandidateVoteCount(roomId: string, candidateId: Id): number {
    const state = this.getStepState(roomId);
    const votes = state?.votes.get(candidateId);
    return votes ? votes.size : 0;
  }

  /**
   * 최종 후보를 계산합니다
   */
  calculateFinalLocation(roomId: string): LocationCandidate | undefined {
    const state = this.getStepState(roomId);
    if (!state) return undefined;
    const room = this.roomStore.getRoom(roomId);
    if (!room) return undefined;
    let finalLocation: LocationCandidate | undefined;
    let maxVotes = 0;
    state.candidates.forEach((candidate) => {
      const votes = state.votes.get(candidate.id);
      if (votes && votes.size > maxVotes) {
        maxVotes = votes.size;
        finalLocation = candidate;
      }
    });
    return finalLocation;
  }

  /**
   * 사용자가 특정 후보에 투표했는지 확인합니다
   */
  hasUserVoted(roomId: string, candidateId: Id, userId: Id): boolean {
    const state = this.getStepState(roomId);
    const votes = state?.votes.get(candidateId);
    return votes ? votes.has(userId) : false;
  }

  /**
   * 최대 후보 수를 설정합니다
   */
  setMaxCandidates(roomId: string, maxCandidates: number): boolean {
    if (maxCandidates < 1 || maxCandidates > 50) {
      return false;
    }

    this.updateStepState(roomId, (state) => {
      state.maxCandidates = maxCandidates;
    });

    this.logger.log(
      `Set max candidates to ${maxCandidates} for room ${roomId}`,
    );
    return true;
  }

  /**
   * 후보의 투표자 목록을 가져옵니다
   */
  getCandidateVoters(roomId: string, candidateId: Id): Id[] {
    const state = this.getStepState(roomId);
    const votes = state?.votes.get(candidateId);
    return votes ? Array.from(votes) : [];
  }

  /**
   * 사용자가 투표한 후보들을 가져옵니다
   */
  getUserVotes(roomId: string, userId: Id): Id[] {
    const state = this.getStepState(roomId);
    if (!state) return [];

    const userVotes: Id[] = [];
    state.votes.forEach((votes, candidateId) => {
      if (votes.has(userId)) {
        userVotes.push(candidateId);
      }
    });

    return userVotes;
  }

  /**
   *  투표 상태를 가져옵니다
   */
  getVoteStates(roomId: string): Map<Id, Set<Id>> {
    const state = this.getStepState(roomId);
    return state?.votes ?? new Map<Id, Set<Id>>();
  }

  getSerializedVoteStates(roomId: string): Record<Id, Id[]> {
    return this.votesRecord(this.getStepState(roomId));
  }
}
