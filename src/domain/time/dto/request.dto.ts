// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** pick-times. 고른 구간 전체를 매번 보낸다(예: '12:00–13:30') */
export interface TimePickDto {
  times: string[];
}
