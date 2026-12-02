// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** add-location-candidate. id 는 서버가 만든다 */
export interface AddLocationCandidateDto {
  placeName: string;
  lat: number;
  lng: number;
  address?: string;
  /** 카카오 장소 검색 결과의 id·place_url·category_name·category_group_code. 식당 맞춤 메뉴에 쓴다(없어도 된다) */
  placeId?: string;
  placeUrl?: string;
  categoryName?: string;
  categoryGroupCode?: string;
}

/** remove-location, vote-location */
export interface CandidateIdDto {
  candidateId: string;
}
