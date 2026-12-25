import {
  applyDecorators,
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { RequirePermission } from '../decorators/require-permission.decorator';
import { AlcanceTutor, AlcanceTutorService } from './alcance-tutor';

export const SOLO_LO_MIO_KEY = 'soloLoMio';

type PeticionConAlcance = Request & { alcanceTutor?: AlcanceTutor };

/** Corre después de los guards globales: ya hay sesión y permiso comprobados. */
@Injectable()
export class AlcanceTutorGuard implements CanActivate {
  constructor(private readonly alcances: AlcanceTutorService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const peticion = context.switchToHttp().getRequest<PeticionConAlcance>();
    if (!peticion.user) return false;
    peticion.alcanceTutor = await this.alcances.deLaSesion(peticion.user);
    return true;
  }
}

/**
 * Ruta que solo alcanza los registros de quien pregunta. Exige el permiso y deja lista la
 * identidad para `@Alcance()`. Vale también para un superusuario: ve lo suyo, no lo de todos.
 */
export const SoloLoMio = (permiso: string) =>
  applyDecorators(RequirePermission(permiso), SetMetadata(SOLO_LO_MIO_KEY, true), UseGuards(AlcanceTutorGuard));

export const Alcance = createParamDecorator((_: unknown, context: ExecutionContext): AlcanceTutor => {
  const { alcanceTutor } = context.switchToHttp().getRequest<PeticionConAlcance>();
  if (!alcanceTutor) throw new ForbiddenException('La ruta no declara @SoloLoMio.');
  return alcanceTutor;
});
