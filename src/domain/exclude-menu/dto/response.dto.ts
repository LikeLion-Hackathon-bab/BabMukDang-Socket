import { IsArray } from 'class-validator';
import type { MenuRecommendation } from 'src/domain/menu/types/menu.type';

export class ExclusionMenuResponseDto {
  @IsArray()
  // @ValidateNested({ each: true })
  // @Type(() =>  {}MenuRecommendation)
  availableMenus: MenuRecommendation[];
}
