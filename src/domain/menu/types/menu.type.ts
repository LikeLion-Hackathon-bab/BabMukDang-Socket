import { Id } from 'src/domain/common/types';

export interface MenuStore {
  availableMenus: MenuRecommendation[]; // menuId -> MenuRecommendation
  menuPerUserSelections: Map<Id, Set<Id>>; // menuId -> Set<userId>
  maxMenusPerUser: number; // 사용자당 최대 선택 가능한 메뉴 수
  selectionDeadline?: number; // 선택 마감 시간 (timestamp)
}

/**
 * 참여자 한 명의 음식 취향(Spring 온보딩·프로필 값). 코드는 food_code 의 9001xxxx(음식 종류)·9002xxxx(재료 묶음).
 * customAllergies 는 직접 입력한 알레르기 글자(예: "새우").
 * customLikes·customDislikes 는 직접 입력한 좋아하는/못 먹는 음식 글자(예: "떡볶이"). 메뉴 이름에 있으면 점수에 넣는다.
 */
export interface MemberTaste {
  likes?: string[];
  dislikes?: string[];
  allergies?: string[];
  customAllergies?: string[];
  customLikes?: string[];
  customDislikes?: string[];
}

export interface MenuRecommendation {
  code: Id;
  label: string;
  /** 메뉴판에서 AI 추천으로 온 후보면 true, 기본 메뉴로 채운 후보면 false */
  recommended?: boolean;
  /** 약속 장소가 식당일 때 그 식당 종류에 맞춰 먼저 올린 메뉴면 true */
  fitsPlace?: boolean;
}

// recommendations": [
//   {
//       "code": "05011001",
//       "label": "비빔밥",
//       "group_score": 0.5099,
//       "member_scores": {
//           "user_a": 0.5929,
//           "user_b": 0.4659,
//           "user_c": 0.6503,
//           "user_d": 0.3304
//       },
//       "reasons": [
//           "중간 취향",
//           "최근 3일 내 미섭취"
//       ]
//   },
//   {
//       "code": "02011027",
//       "label": "자장면",
//       "group_score": 0.5018,
//       "member_scores": {
//           "user_a": 0.4136,
//           "user_b": 0.6258,
//           "user_c": 0.546,
//           "user_d": 0.4218
//       },
//       "reasons": [
//           "중간 취향",
//           "최근 3일 내 미섭취"
//       ]
//   },
//   {
//       "code": "03021005",
//       "label": "불고기",
//       "group_score": 0.4147,
//       "member_scores": {
//           "user_a": 0.3724,
//           "user_b": 0.5468,
//           "user_c": 0.4242,
//           "user_d": 0.3153
//       },
//       "reasons": [
//           "중간 취향",
//           "최근 3일 내 미섭취"
//       ]
//   },
//   {
//       "code": "11015001",
//       "label": "잡채",
//       "group_score": 0.3725,
//       "member_scores": {
//           "user_a": 0.3518,
//           "user_b": 0.3133,
//           "user_c": 0.3949,
//           "user_d": 0.4299
//       },
//       "reasons": [
//           "중간 취향",
//           "최근 3일 내 미섭취"
//       ]
//   }
// ],
