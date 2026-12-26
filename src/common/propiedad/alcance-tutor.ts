import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../errors/error-negocio';
import type { AuthUser } from '../types/auth-user.type';

const EMITIDOS = new WeakSet<object>();

/**
 * Prueba de que se sabe quién pregunta. Todo lo de «solo lo mío» la exige como argumento y
 * solo `AlcanceTutorService` la fabrica, a partir de la sesión: no hay forma de construirla
 * con un número que alguien haya enviado.
 */
export interface AlcancePersona {
  readonly idPersona: string;
}
export interface AlcanceTutor extends AlcancePersona {
  readonly idTutor: string;
}

export function exigirAlcance<T extends AlcancePersona>(alcance: T): T {
  if (EMITIDOS.has(alcance)) return alcance;
  throw new ForbiddenException('No se pudo comprobar de quién son estos datos.');
}

@Injectable()
export class AlcanceTutorService {
  constructor(private readonly dataSource: DataSource) {}

  /** Para lo que pertenece a la persona que lo hizo, como las ventas de una caja. */
  deLaPersona(usuario: AuthUser): AlcancePersona {
    const alcance = Object.freeze({ idPersona: usuario.idPersona });
    EMITIDOS.add(alcance);
    return alcance;
  }

  async deLaSesion(usuario: AuthUser): Promise<AlcanceTutor> {
    const [ficha] = (await this.dataSource.query(
      `SELECT id_tutor FROM persona.persona_tutor WHERE id_persona = $1 AND estado_registro IS NOT FALSE`,
      [usuario.idPersona],
    )) as Array<{ id_tutor: string }>;
    if (!ficha) {
      throw new ErrorNegocio(
        HttpStatus.FORBIDDEN,
        'Tu usuario no está vinculado a una ficha de tutor activa. Consulta con administración.',
        { code: 'SIN_FICHA_TUTOR' },
      );
    }
    const alcance = Object.freeze({ idTutor: String(ficha.id_tutor), idPersona: usuario.idPersona });
    EMITIDOS.add(alcance);
    return alcance;
  }
}
