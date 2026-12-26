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
import { AlcancePersona, AlcanceTutorService } from './alcance-tutor';

export const SOLO_LO_MIO_KEY = 'soloLoMio';

type PeticionConAlcance = Request & { alcancePropio?: AlcancePersona };

/** Corre después de los guards globales: ya hay sesión y permiso comprobados. */
@Injectable()
export class AlcanceTutorGuard implements CanActivate {
  constructor(private readonly alcances: AlcanceTutorService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const peticion = context.switchToHttp().getRequest<PeticionConAlcance>();
    if (!peticion.user) return false;
    peticion.alcancePropio = await this.alcances.deLaSesion(peticion.user);
    return true;
  }
}

/** Igual, para lo que es de la persona y no de una ficha de tutor. */
@Injectable()
export class AlcancePersonaGuard implements CanActivate {
  constructor(private readonly alcances: AlcanceTutorService) {}

  canActivate(context: ExecutionContext): boolean {
    const peticion = context.switchToHttp().getRequest<PeticionConAlcance>();
    if (!peticion.user) return false;
    peticion.alcancePropio = this.alcances.deLaPersona(peticion.user);
    return true;
  }
}

/**
 * Ruta que solo alcanza los registros de quien pregunta. Exige el permiso y deja lista la
 * identidad para `@Alcance()`. Vale también para un superusuario: ve lo suyo, no lo de todos.
 * `de` dice de quién son: de la ficha de tutor o de la persona que inició la sesión.
 */
export const SoloLoMio = (permiso: string, de: 'tutor' | 'persona' = 'tutor') =>
  applyDecorators(
    RequirePermission(permiso),
    SetMetadata(SOLO_LO_MIO_KEY, true),
    UseGuards(de === 'tutor' ? AlcanceTutorGuard : AlcancePersonaGuard),
  );

export const Alcance = createParamDecorator((_: unknown, context: ExecutionContext): AlcancePersona => {
  const { alcancePropio } = context.switchToHttp().getRequest<PeticionConAlcance>();
  if (!alcancePropio) throw new ForbiddenException('La ruta no declara @SoloLoMio.');
  return alcancePropio;
});
