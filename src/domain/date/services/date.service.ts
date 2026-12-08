import { Injectable } from '@nestjs/common';
import { UserPicksStepService } from 'src/domain/room/services/user-picks-step.service';

/** 초대방 날짜 고르기. 모두가 고른 날짜 중 가장 빠른 공통 날짜로 정한다 */
@Injectable()
export class DateService extends UserPicksStepService {
  protected readonly stage = 'date';
  protected readonly field = 'dates';
  protected readonly nextStage = 'time';

  protected calculateFinal(roomId: string): string | undefined {
    return this.calculateFinalDate(roomId);
  }

  /**
   * 모든 유저가 선택한 날짜들의 교집합 중 가장 빠른 날짜를 반환합니다.
   * 날짜 문자열은 표준 Date 파싱이 가능하면 시간으로 비교하고,
   * 불가능할 경우 문자열 사전순 비교로 대체합니다.
   */
  calculateFinalDate(roomId: string): string | undefined {
    const state = this.getStepState(roomId);
    if (!state) return undefined;
    const entries: string[][] = Array.from(state.pickedByUser.values());
    if (entries.length === 0) return undefined;

    // 교집합
    let intersection: Set<string> = new Set<string>(entries[0] ?? []);
    for (let i = 1; i < entries.length; i++) {
      const cur: Set<string> = new Set<string>(entries[i] ?? []);
      const filtered: string[] = Array.from(intersection).filter((d) =>
        cur.has(d),
      );
      intersection = new Set<string>(filtered);
      if (intersection.size === 0) break;
    }
    if (intersection.size === 0) return undefined;

    // 가장 빠른 날짜 선택
    const dates: string[] = Array.from(intersection);
    const toTime = (s: string) => {
      const t = Date.parse(s);
      return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
    };
    dates.sort((a: string, b: string) => {
      const ta = toTime(a);
      const tb = toTime(b);
      if (ta === Number.POSITIVE_INFINITY && tb === Number.POSITIVE_INFINITY) {
        return a.localeCompare(b);
      }
      return ta - tb;
    });
    return dates[0];
  }
}
