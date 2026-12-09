import { Type } from 'class-transformer';
import {
  IsArray,
  IsNumber,
  IsObject,
  IsString,
  ValidateNested,
} from 'class-validator';
import type { MenuRecommendation } from '../types/menu.type';

export class MenuRecommendationDto {
  @IsString()
  code!: string;

  @IsString()
  label!: string;

  @IsNumber()
  group_score!: number;

  @IsObject()
  member_scores!: Record<string, number>;

  @IsArray()
  @IsString({ each: true })
  reasons!: string[];
}

class PerUserDto {
  @IsString()
  user_id!: string;

  @IsArray()
  @IsString({ each: true })
  excluded_codes!: string[];

  @IsArray()
  @IsString({ each: true })
  overrides_applied!: string[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TasteTopDto)
  taste_top!: TasteTopDto[];
}

class TasteTopDto {
  @IsString()
  code!: string;

  @IsString()
  label!: string;

  @IsNumber()
  score!: number;
}

class GroupExcludedDto {
  @IsString()
  mode!: string;

  @IsArray()
  @IsString({ each: true })
  codes!: string[];
}

class ParamsDto {
  @IsString()
  taste_mode!: string;

  @IsString()
  exclude_mode!: string;

  @IsObject()
  weights!: Record<string, number>;

  @IsNumber()
  top_k!: number;
}

export class MenuRecommendationResponseDto {
  @IsString()
  group_id!: string;

  @IsArray()
  @IsString({ each: true })
  user_ids!: string[];

  @IsNumber()
  exclude_days!: number;

  @IsArray()
  @IsString({ each: true })
  excluded_codes!: string[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PerUserDto)
  per_user!: PerUserDto[];

  @IsObject()
  @ValidateNested()
  @Type(() => GroupExcludedDto)
  group_excluded!: GroupExcludedDto;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MenuRecommendationDto)
  recommendations!: MenuRecommendationDto[];

  @IsObject()
  @ValidateNested()
  @Type(() => ParamsDto)
  params!: ParamsDto;
}

/**
 * 추천 AI 응답(MenuRecommendationResponseDto)에서 메뉴판에 쓰는 code·label 만 꺼낸다.
 * 응답은 다른 서버가 주는 값이라 모양을 믿지 않는다. recommendations 가 배열이 아니면 빈 배열,
 * code·label 이 글자가 아닌 항목은 뺀다(나머지 거르기는 buildMenuBallot 이 한다).
 */
export function readRecommendations(body: unknown): MenuRecommendation[] {
  if (typeof body !== 'object' || body === null) return [];
  const list = (body as { recommendations?: unknown }).recommendations;
  if (!Array.isArray(list)) return [];
  const out: MenuRecommendation[] = [];
  for (const item of list as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const { code, label } = item as { code?: unknown; label?: unknown };
    if (typeof code === 'string' && typeof label === 'string')
      out.push({ code, label });
  }
  return out;
}
