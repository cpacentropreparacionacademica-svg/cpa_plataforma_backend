import { HttpStatus } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';

type Fila = Record<string, unknown>;

/** Una persona ya registrada, bloqueada hasta que termine el alta que la va a usar. */
export async function exigirPersona(manager: EntityManager, idPersona: number | string): Promise<Fila> {
  const [persona] = (await manager.query(`SELECT * FROM persona.persona WHERE id_persona = $1 FOR UPDATE`, [
    idPersona,
  ])) as Fila[];
  if (persona && String(persona.estado_registro ?? 'activo').toLowerCase() === 'activo') return persona;
  throw new ErrorNegocio(
    HttpStatus.UNPROCESSABLE_ENTITY,
    persona
      ? 'La persona elegida está desactivada. Actívala antes de continuar.'
      : 'La persona elegida no existe. Vuelve a seleccionarla.',
    { code: 'REFERENCIA_INEXISTENTE', field: 'id_persona' },
  );
}

/** El correo identifica a una persona: si ya está registrado, se usa esa ficha. */
export async function exigirCorreoLibre(manager: EntityManager, email: unknown): Promise<void> {
  if (!email) return;
  const [otra] = (await manager.query(
    `SELECT id_persona FROM persona.persona WHERE LOWER(email) = LOWER($1) LIMIT 1`,
    [email],
  )) as Fila[];
  if (!otra) return;
  throw new ErrorNegocio(
    HttpStatus.CONFLICT,
    `Ese correo ya pertenece a la persona ${String(otra.id_persona)}. Dale acceso a esa ficha en vez de crear otra.`,
    { code: 'YA_EXISTE', field: 'email' },
  );
}
