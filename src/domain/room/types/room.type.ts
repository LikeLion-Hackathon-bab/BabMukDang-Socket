import { Id } from 'src/domain/common/types';
import { Participant } from 'src/domain/room/dto';
import { ChatMessage } from 'src/domain/chat/types/chat.type';
import {
  MemberTaste,
  MenuRecommendation,
  MenuStore,
} from 'src/domain/menu/types/menu.type';
import { ExcludeMenuStore } from 'src/domain/exclude-menu/types/exclude-menu.types';
import {
  LocationCandidate,
  LocationStore,
} from 'src/domain/location/types/location.type';
import {
  FinalRestaurant,
  RestaurantStore,
} from 'src/domain/restaurant/types/restaurant.type';
import { DateStore } from 'src/domain/date/types/date.type';
import { TimeStore } from 'src/domain/time/types/time.type';
import {
  AnnouncementStage,
  InvitationStage,
} from 'src/domain/common/types/stage';

export interface FinalState {
  location: LocationCandidate | undefined;
  excludeMenu: MenuRecommendation[] | undefined;
  menu: MenuRecommendation | undefined;
  restaurant: FinalRestaurant | undefined;
  time: string;
  date: string;
}
export interface RoomStore {
  roomId: Id;
  version: number;
  updatedAt: number;
  stage: AnnouncementStage | InvitationStage;
  participants: Map<Id, ExtendedParticipant>; // userId -> ExtendedParticipant
  recentMenu: Map<Id, MenuRecommendation[]>; // userId -> MenuRecommendation[]
  /** userId -> 음식 취향. 메뉴 투표 후보를 고를 때 쓴다. 예전 스냅샷에는 없다 */
  tastes?: Map<Id, MemberTaste>;
  timeout: NodeJS.Timeout | undefined;
  chat: ChatMessage[];
  meetingAt?: string;
  locationInitial?: string;
  date?: DateStore;
  time?: TimeStore;
  location?: LocationStore;
  restaurant?: RestaurantStore;
  menu?: MenuStore;
  excludeMenu?: ExcludeMenuStore;
  final: FinalState;
  /** 방금 나간 사람(userId → 나간 시각 ms). 늦게 온 시드가 다시 넣지 않게 한다(재리뷰 R2-5) */
  departed?: Map<Id, number>;
  /** 단계 번호. 단계가 바뀌거나 같은 단계를 다시 할 때마다 1 오른다. 예전 스냅샷에는 없다(0으로 본다) */
  stageSeq?: number;
  /** 지금 단계의 마감 시각(epoch ms, 서버 기준). 없으면 타이머 없음(대기·완료 단계, 멈춤) */
  deadlineAt?: number;
  /** 지금 단계에서 연장을 이미 썼는지(옛 스냅샷. 새 방은 extendCount 를 쓴다) */
  extended?: boolean;
  /** 지금 단계에서 연장한 횟수 */
  extendCount?: number;
  /** 지금 단계에서 사람마다 연장한 횟수(userId → 횟수) */
  extendedByUser?: Record<string, number>;
  /** 지금 단계에서 마지막으로 연장한 시각(epoch ms). 동시에 누른 연장을 한 번으로 묶는다 */
  lastExtendAt?: number;
  /** 지금 단계에서 마지막으로 연장한 사람 */
  lastExtendBy?: string;
  /** 지금 단계에서 '한 명만 남음'으로 남은 시간을 이미 줄였는지 */
  shortened?: boolean;
  /** 재조율(앞 단계로 돌아가기)을 쓴 횟수 */
  recoordinations?: number;
  /** 마지막으로 준 채팅 번호 */
  chatSeq?: number;
  /** 사람마다 다시 고르기를 쓴 횟수(userId → 횟수) */
  recoordinatedBy?: Record<string, number>;
  /** AI 메뉴 다시 추천받기를 쓴 횟수(#155) */
  menuRerolls?: number;
  /** 다시 추천받기 전에 메뉴판에 올랐던 메뉴(code·label). 새 메뉴판에서 뺀다(#155) */
  menuShown?: { code: string; label: string }[];
  /** 단계마다 결과가 안 정해져 다시 고르게 한 횟수(단계 → 횟수). 한도를 넘으면 자동으로 정한다(#187) */
  stageRetries?: Record<string, number>;
  /** 마지막 확인 단계에서 마감돼 타이머를 멈춤. 다시 들어와도 새로 걸지 않는다 */
  timerSettled?: boolean;
  /** 마지막(식당) 단계 마감 뒤 한 번 준 유예를 썼는지(C-02). 라운드마다 새로 준다 */
  lastStageGraceUsed?: boolean;
}

export interface ExtendedParticipant extends Participant {
  userProfileImageURL?: string;
  ready: boolean;
}
