// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** add-location-candidate. id 는 서버가 만든다 */
export interface AddLocationCandidateDto {
  placeName: string;
  lat: number;
  lng: number;
  address?: string;
}

/** remove-location, vote-location */
export interface CandidateIdDto {
  candidateId: string;
}
