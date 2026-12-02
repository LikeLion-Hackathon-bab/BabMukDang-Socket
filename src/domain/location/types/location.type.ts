import { Id } from 'src/domain/common/types';

export interface LocationStore {
  candidates: Map<Id, LocationCandidate>; // candidateId -> raw
  votes: Map<Id, Set<Id>>; // candidateId -> Set<userId>
  maxCandidates: number; // 최대 후보 수
}

export interface LocationCandidate {
  id: Id;
  placeName: string;
  lat: number;
  lng: number;
  address: string;
  /**
   * 장소가 식당·카페면 우리 식당 종류(place-menu.ts key·label). 지하철역·주소 등은 없다.
   * 카카오 분류 원문은 저장하지 않는다
   */
  placeType?: { key: string; label: string };
  /** 식당이면 카카오 장소 id·장소 페이지 주소. 식당 고르기 단계에서 이 식당을 맨 앞에 둘 때 쓴다 */
  placeId?: string;
  placeUrl?: string;
}
