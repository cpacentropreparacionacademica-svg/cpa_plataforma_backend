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
export interface AlcanceTutor {
  readonly idTutor: string;
  readonly idPersona: string;
}

export function exigirAlcance(alcance: AlcanceTutor): AlcanceTutor {
  if (EMITIDOS.has(alcance)) return alcance;
  throw new ForbiddenException('No se pudo comprobar de quién son estos datos.');
}

@Injectable()
export class AlcanceTutorService {
  constructor(private readonly dataSource: DataSource) {}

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
