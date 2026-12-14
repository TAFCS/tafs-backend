import {
  Inject,
  Injectable,
  UnauthorizedException,
  forwardRef,
} from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { IJwtParentPayload } from '../interfaces/jwt-payload.interface';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AccessService } from '../../access/access.service';
import { assertViewAsParentStillAllowed } from '../../../common/auth/parent-impersonation';

@Injectable()
export class JwtParentStrategy extends PassportStrategy(
  Strategy,
  'jwt-parent',
) {
  constructor(
    configService: ConfigService,
    private prisma: PrismaService,
    @Inject(forwardRef(() => AccessService))
    private accessService: AccessService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_SECRET') as string,
    });
  }

  async validate(payload: IJwtParentPayload): Promise<IJwtParentPayload> {
    if (payload.userType !== 'PARENT') {
      throw new UnauthorizedException('Invalid token type');
    }

    const family = await this.prisma.families.findUnique({
      where: { id: payload.familyId },
      select: { id: true, deleted_at: true, password_hash: true },
    });
    if (!family || family.deleted_at) {
      throw new UnauthorizedException('Account is deleted');
    }

    // TAFSD-732: a super admin viewing the app as this family. The family
    // need not have signed up for the app; the admin must still be allowed.
    if (payload.impersonatorId) {
      await assertViewAsParentStillAllowed(
        this.accessService,
        this.prisma,
        payload,
      );
      return payload;
    }

    if (!family.password_hash) {
      throw new UnauthorizedException('Account is deleted');
    }

    return payload;
  }
}
