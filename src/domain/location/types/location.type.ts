import { Id } from 'src/domain/common/types';
import type { PlaceRef } from 'src/domain/common/place-ref';

export interface LocationStore {
  candidates: Map<Id, LocationCandidate>; // candidateId -> raw
  votes: Map<Id, Set<Id>>; // candidateId -> Set<userId>
  maxCandidates: number; // 최대 후보 수
}

/**
 * 장소 후보(#176). 카카오 이름·주소·좌표는 두지 않는다. 화면이 ref 로 그때그때 찾는다.
 */
export interface LocationCandidate {
  id: Id;
  /** 찾지 못했을 때 보일 글자: 사용자가 친 검색어. 지도에서 찍은 곳은 '지도에서 고른 위치' */
  label: string;
  ref: PlaceRef;
  /** 후보를 올린 사람. 한 사람이 후보를 2개 넘게 올리면 가장 새 것을 바꾼다 */
  userId?: Id;
  /**
   * 장소가 식당·카페면 우리 식당 종류(place-menu.ts key·label). 지하철역·주소 등은 없다.
   * 카카오 분류 원문은 저장하지 않는다
   */
  placeType?: { key: string; label: string };
}
