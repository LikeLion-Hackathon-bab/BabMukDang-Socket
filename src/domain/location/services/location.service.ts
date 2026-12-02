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

/** 카카오 장소 페이지 주소. 다른 주소는 받지 않는다(화면이 링크로 연다) */
const KAKAO_PLACE_URL = /^https?:\/\/place\.map\.kakao\.com\/\d{1,20}$/;

/**
 * 장소 검색 결과가 식당·카페면 우리 식당 종류와 카카오 장소 id·주소를 돌려준다. 아니면 빈 값.
 * 카카오 분류 원문(category_name)은 여기서 종류 key 로 바꾸고 저장하지 않는다.
 * 지도에서 직접 고른 위치·옛 화면은 이 값들을 보내지 않으니 지금처럼 동작한다.
 */
export function restaurantInfoOf(
  payload: unknown,
): Pick<LocationCandidate, 'placeType' | 'placeId' | 'placeUrl'> {
  if (!payload || typeof payload !== 'object') return {};
  const p = payload as Record<string, unknown>;
  const categoryName =
    typeof p.categoryName === 'string' && p.categoryName.length <= 100
      ? p.categoryName
      : undefined;
  const groupCode =
    typeof p.categoryGroupCode === 'string' && p.categoryGroupCode.length <= 10
      ? p.categoryGroupCode
      : undefined;
  const placeType = placeTypeOf(categoryName, groupCode);
  if (!placeType) return {};
  const out: Pick<LocationCandidate, 'placeType' | 'placeId' | 'placeUrl'> = {
    placeType,
  };
  if (typeof p.placeId === 'string' && /^\d{1,20}$/.test(p.placeId))
    out.placeId = p.placeId;
  if (typeof p.placeUrl === 'string' && KAKAO_PLACE_URL.test(p.placeUrl))
    out.placeUrl = p.placeUrl;
  return out;
}

/** 같은 장소로 보는 거리(m). 지하철역 출구·건물 입구처럼 좌표가 조금 다른 경우를 묶는다 */
export const SAME_PLACE_METERS = 30;

const norm = (v: unknown) =>
  typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';

/** 두 좌표 사이 거리(m) */
export function distanceMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * 같은 장소인가. 이름이 같아야 하고, 주소도 같거나 30m 안이어야 한다.
 * - 검색 결과를 두 사람이 고른 경우: 이름·주소가 같다
 * - 지도에서 거의 같은 곳을 누른 경우: 이름(주소로 채운 이름)이 같고 30m 안이다
 * 같은 건물의 다른 가게는 주소가 같아도 이름이 달라 따로 둔다.
 * 주소를 못 찾은 지도 위치('지도에서 고른 위치')끼리는 거리로만 묶인다.
 */
export function isSamePlace(
  a: Pick<LocationCandidate, 'placeName' | 'lat' | 'lng' | 'address'>,
  b: Pick<LocationCandidate, 'placeName' | 'lat' | 'lng' | 'address'>,
): boolean {
  const nameA = norm(a.placeName);
  if (nameA.length === 0 || nameA !== norm(b.placeName)) return false;
  const addrA = norm(a.address);
  if (addrA.length > 0 && addrA === norm(b.address)) return true;
  return (
    Number.isFinite(a.lat) &&
    Number.isFinite(a.lng) &&
    Number.isFinite(b.lat) &&
    Number.isFinite(b.lng) &&
    distanceMeters(a, b) <= SAME_PLACE_METERS
  );
}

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
    if (!payload.placeName || typeof payload.placeName !== 'string')
      return false;
    if (typeof payload.lat !== 'number' || typeof payload.lng !== 'number')
      return false;
    if (payload.lat < -90 || payload.lat > 90) return false;
    if (payload.lng < -180 || payload.lng > 180) return false;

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
    placeName,
    lat,
    lng,
    address,
    userId,
    restaurant = {},
  }: {
    roomId: string;
    placeName: string;
    lat: number;
    lng: number;
    address: string;
    userId: string;
    restaurant?: Pick<LocationCandidate, 'placeType' | 'placeId' | 'placeUrl'>;
  }): {
    replaced?: LocationCandidate;
    duplicateOf?: LocationCandidate;
    /** 같은 장소 후보에 식당 정보를 새로 채웠다 */
    enriched?: boolean;
  } {
    const state = this.getStepState(roomId);
    let replaced: LocationCandidate | undefined;

    // 이미 있는 장소면 새 후보를 만들지 않는다. 같은 장소가 두 줄로 나뉘어 표가 갈리던 문제(#153)
    const duplicateOf = state
      ? Array.from(state.candidates.values()).find((c) =>
          isSamePlace(c, { placeName, lat, lng, address }),
        )
      : undefined;
    if (duplicateOf) {
      // 지도에서 먼저 넣은 같은 장소를 검색으로 다시 넣으면 식당 정보만 채운다
      if (!duplicateOf.placeType && restaurant.placeType) {
        this.updateStepState(roomId, () =>
          Object.assign(duplicateOf, restaurant),
        );
        return { duplicateOf, enriched: true };
      }
      return { duplicateOf };
    }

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
      placeName,
      lat,
      lng,
      address,
      ...restaurant,
    };
    this.updateStepState(roomId, (state) => {
      state.candidates.set(candidateId, candidate);
      state.votes.set(candidateId, new Set<Id>());
    });

    this.logger.log(
      `Added candidate ${candidateId} (${placeName}) to room ${roomId}`,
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
