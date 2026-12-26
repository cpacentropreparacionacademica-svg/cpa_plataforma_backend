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

/**
 * Avisos de un alta con el correo de otra persona. Se acepta: una familia puede compartirlo. Si
 * ambas llegaran a tener usuario, la base lo impide, porque con el correo también se entra.
 */
export async function avisosDeCorreo(manager: EntityManager, persona: Fila): Promise<string[]> {
  if (!persona.email) return [];
  const otras = (await manager.query(
    `SELECT id_persona FROM persona.persona
      WHERE persona.fn_dato_de_acceso(email) = persona.fn_dato_de_acceso($1) AND id_persona <> $2
      ORDER BY id_persona LIMIT 6`,
    [persona.email, persona.id_persona],
  )) as Fila[];
  if (!otras.length) return [];
  const numeros = otras.slice(0, 5).map(({ id_persona }) => String(id_persona));
  const quienes = numeros.length === 1 ? `la persona ${numeros[0]}` : `las personas ${numeros.join(', ')}`;
  const mas = otras.length > numeros.length ? ' y otras' : '';
  return [`Ese correo también es de ${quienes}${mas}. Si es la misma persona, usa esa ficha en vez de tener dos.`];
}

/** Para una cuenta el correo sirve de entrada: si ya está registrado, se usa esa ficha. */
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
