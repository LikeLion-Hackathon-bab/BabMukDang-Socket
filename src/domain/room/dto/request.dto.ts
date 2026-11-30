/** ready-state. 검사는 src/domain/common/ws-payload.ts 가 한다 */
export interface ReadyStateDto {
  isReady: boolean;
  /** 화면이 보고 있는 단계 번호(stage-changed.stageSeq). 옛 화면은 보내지 않는다 */
  stageSeq?: number;
}
