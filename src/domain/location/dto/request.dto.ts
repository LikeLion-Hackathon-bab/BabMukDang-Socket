// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다
import type { PlaceRef } from 'src/domain/common/place-ref';

/** add-location-candidate. id 는 서버가 만든다 */
export interface AddLocationCandidateDto {
  /** 장소 참조(#176): 카카오 장소 id·place_url·사용자가 친 검색어·검색 기준점, 또는 지도에서 찍은 점 */
  ref: PlaceRef;
  /** 카카오 장소 검색 결과의 category_name·category_group_code. 식당 맞춤 메뉴에 쓰고 버린다(없어도 된다) */
  categoryName?: string;
  categoryGroupCode?: string;
}

/** remove-location, vote-location */
export interface CandidateIdDto {
  candidateId: string;
}
