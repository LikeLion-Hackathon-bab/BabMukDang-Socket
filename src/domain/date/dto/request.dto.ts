// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** pick-dates. 고른 날짜 전체를 매번 보낸다(예: '25. 08. 02') */
export interface DatePickDto {
  dates: string[];
}
