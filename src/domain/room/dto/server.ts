import {
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  MemberTaste,
  MenuRecommendation,
} from 'src/domain/menu/types/menu.type';

//스프링 서버에서 사용하는 DTO
export class AnnouncementRequestDto {
  @IsString()
  @IsNotEmpty()
  announcementId: string;
  @IsString()
  @IsNotEmpty()
  location: string;
  @IsString()
  @IsNotEmpty()
  meetingAt: string;
  @IsArray()
  @IsNotEmpty()
  participants: [
    {
      userId: string;
      userName: string;
      userProfileImageURL: string;
    },
  ];
  @IsArray()
  @IsNotEmpty()
  /** 참여자별 최근 식사와 음식 취향(취향 필드는 없을 수 있다) */
  recentMenu: [
    {
      userId: string;
      menu: MenuRecommendation[];
    } & MemberTaste,
  ];
  /** true 면 participants 가 정답 명단이다(입장 API). 없는 참가자는 뺀다. ?authoritative=true 와 같다 */
  @IsOptional()
  @IsBoolean()
  authoritative?: boolean;
}
export class InvitationRequestDto {
  @IsString()
  @IsNotEmpty()
  invitationId: string;
  @IsArray()
  @IsNotEmpty()
  participants: [
    {
      userId: string;
      /** Spring 이 보내는 이름 필드(공고와 같음) */
      userName?: string;
      /** 예전 형식 */
      username?: string;
      userProfileImageURL: string;
    },
  ];
  // participantNames: string[];
  @IsArray()
  @IsNotEmpty()
  /** 참여자별 최근 식사와 음식 취향(취향 필드는 없을 수 있다) */
  recentMenu: [
    {
      userId: string;
      menu: MenuRecommendation[];
    } & MemberTaste,
  ];
  /** true 면 participants 가 정답 명단이다(입장 API). 없는 참가자는 뺀다. ?authoritative=true 와 같다 */
  @IsOptional()
  @IsBoolean()
  authoritative?: boolean;
}
export class AnnouncementResultRequestDto {
  @IsObject()
  @IsNotEmpty()
  location: string;
  @IsString()
  @IsNotEmpty()
  meetingDate: string;
  @IsString()
  @IsNotEmpty()
  meetingTime: string;
  @IsString()
  @IsNotEmpty()
  author: {
    name: string;
  };
}
export class InvitationResultRequestDto {
  @IsObject()
  @IsNotEmpty()
  location: string;
  @IsString()
  @IsNotEmpty()
  meetingDate: string;
  @IsString()
  @IsNotEmpty()
  meetingTime: string;
  @IsString()
  @IsNotEmpty()
  author: {
    name: string;
  };
}

export interface RestaurantInfo {
  placeId: string;
  placeName: string;
  addressName: string;
  roadAddressName: string;
  phoneNumber: string;
  placeUrl: string;
  categoryGroupCode: string;
  categoryGroupName: string;
  categoryName: string;
  x: number;
  y: number;
}

/** Spring → Socket 참여 취소 알림 (contracts/participation-cancel.md §3) */
export class LeaveRoomDto {
  // 계약은 문자열이지만 숫자로 와도 받는다(방 생성 participants[].userId 와 같은 문자열로 맞춤)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'number' ? String(value) : value,
  )
  @IsString()
  @IsNotEmpty()
  userId: string;

  @IsOptional()
  @IsBoolean()
  dissolve?: boolean;
}
