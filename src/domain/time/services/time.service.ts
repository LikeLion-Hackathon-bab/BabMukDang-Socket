import { Injectable } from '@nestjs/common';
import { UserPicksStepService } from 'src/domain/room/services/user-picks-step.service';
import { dropPastPart, pastCutoffMinutes } from './past-time';

/** 초대방 시간 고르기. 모두가 고른 구간의 공통 부분 중 가장 이른 구간으로 정한다 */
@Injectable()
export class TimeService extends UserPicksStepService {
  protected readonly stage = 'time';
  protected readonly field = 'times';
  protected readonly nextStage = 'location';

  protected calculateFinal(roomId: string): string | undefined {
    return this.calculateFinalTime(roomId);
  }

  /**
   * 모든 유저가 선택한 시간 구간의 교집합 중 가장 이른 시작 시간을 반환합니다.
   * 시간 형식: 'HH:mm–HH:mm'.
   */
  calculateFinalTime(roomId: string): string | undefined {
    const state = this.getStepState(roomId);
    if (!state) return undefined;
    const allRanges = Array.from(state.pickedByUser.values());
    if (allRanges.length === 0) return undefined;

    // 유저별 문자열 배열을 [startMin, endMin][]로 파싱
    const parseRange = (r: unknown): [number, number] | null => {
      // 검사 전에 저장된 값이 문자열이 아니어도 계산이 멈추지 않게 건너뛴다
      if (typeof r !== 'string') return null;
      const [s, e] = r.split(/\s*[–-]\s*/);
      if (!s || !e) return null;
      const [sh, sm] = s.split(':').map((v) => parseInt(v, 10));
      const [eh, em] = e.split(':').map((v) => parseInt(v, 10));
      if (
        Number.isNaN(sh) ||
        Number.isNaN(sm) ||
        Number.isNaN(eh) ||
        Number.isNaN(em)
      )
        return null;
      return [sh * 60 + sm, eh * 60 + em];
    };

    const parsedByUser: [number, number][][] = allRanges.map((arr) =>
      (arr ?? [])
        .map(parseRange)
        .filter((x): x is [number, number] => !!x)
        .sort((a, b) => a[0] - b[0]),
    );

    // 사람마다 고른 구간들을 합집합으로 정리한 뒤, 사람끼리 실제 교집합을 구한다.
    // 전에는 사람마다 [가장 이른 시작, 가장 늦은 끝] 한 구간으로 뭉쳐, 떨어진 두 시간대를 고른 사람이
    // 안 되는 시간이 확정됐다(socket-tests D1). 교집합이 없으면 undefined → no-common-time 으로 날짜부터 다시.
    const union = (ranges: [number, number][]): [number, number][] => {
      const out: [number, number][] = [];
      for (const [s, e] of ranges) {
        if (e <= s) continue;
        const last = out[out.length - 1];
        if (last && s <= last[1]) last[1] = Math.max(last[1], e);
        else out.push([s, e]);
      }
      return out;
    };
    const intersect = (
      x: [number, number][],
      y: [number, number][],
    ): [number, number][] => {
      const out: [number, number][] = [];
      let i = 0;
      let j = 0;
      while (i < x.length && j < y.length) {
        const s = Math.max(x[i][0], y[j][0]);
        const e = Math.min(x[i][1], y[j][1]);
        if (s < e) out.push([s, e]);
        if (x[i][1] < y[j][1]) i++;
        else j++;
      }
      return out;
    };
    let common: [number, number][] | undefined;
    for (const ranges of parsedByUser) {
      const mine = union(ranges);
      if (mine.length === 0) return undefined;
      common = common ? intersect(common, mine) : mine;
      if (common.length === 0) return undefined;
    }
    if (!common || common.length === 0) return undefined;
    // 확정 날짜가 오늘이면 이미 지난 부분은 빼고 고른다. 화면에 오래 머문 사이 지난 칸이 남아 있어도
    // 확정하자마자 '지난 약속'이 되지 않게 한다. 남는 구간이 없으면 공통 시간 없음으로 날짜부터 다시.
    common = dropPastPart(
      common,
      pastCutoffMinutes(this.roomStore.getFinalState(roomId)?.date),
    );
    if (common.length === 0) return undefined;
    // 가장 이른 공통 구간
    const [startMax, endMin] = common[0];

    const hh = String(Math.floor(startMax / 60)).padStart(2, '0');
    const mm = String(startMax % 60).padStart(2, '0');
    const eeH = String(Math.floor(endMin / 60)).padStart(2, '0');
    const eeM = String(endMin % 60).padStart(2, '0');
    return `${hh}:${mm}–${eeH}:${eeM}`;
  }
}
