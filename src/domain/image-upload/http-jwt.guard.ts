import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { verifyToken } from 'src/namespace/utils';
import { MemberStatusChecker } from 'src/domain/common/member-status';

export type AuthedRequest = Request & { authUserId?: string };

/**
 * 업로드 서명 발급용 Bearer JWT 가드(보안 리뷰 S3).
 * 소켓 핸드셰이크와 같은 토큰·같은 JWT_SECRET 으로 검증하고, 사용자 id 는 토큰 sub 에서만 꺼낸다.
 */
@Injectable()
export class HttpJwtGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly memberStatus: MemberStatusChecker,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const header = req.get('Authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token)
      throw new UnauthorizedException('인증이 필요합니다.');
    const payload = verifyToken(token, this.jwtService);
    if (!payload?.sub) throw new UnauthorizedException('인증이 필요합니다.');
    // 정지·탈퇴·모든 기기 로그아웃한 회원은 토큰이 살아 있어도 서명을 주지 않는다(Spring 에 확인)
    if ((await this.memberStatus.check(token)) === 'revoked')
      throw new UnauthorizedException('인증이 필요합니다.');
    req.authUserId = String(payload.sub);
    return true;
  }
}
