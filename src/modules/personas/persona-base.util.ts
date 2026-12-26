import { HttpStatus } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import type { PersonaVisibleService } from '../../common/services/persona-visible.service';

type Fila = Record<string, unknown>;
interface Quien {
  personas: PersonaVisibleService;
  actor?: string;
}

/**
 * Avisos de un alta con el correo de otra persona. Se acepta: una familia puede compartirlo. Si
 * ambas llegaran a tener usuario, la base lo impide, porque con el correo también se entra.
 * El número se da solo de las personas que quien registra puede ver.
 */
export async function avisosDeCorreo(
  manager: EntityManager,
  persona: Fila,
  { personas, actor }: Quien,
): Promise<string[]> {
  if (!persona.email) return [];
  const otras = (await manager.query(
    `SELECT id_persona FROM persona.persona
      WHERE persona.fn_dato_de_acceso(email) = persona.fn_dato_de_acceso($1) AND id_persona <> $2
      ORDER BY id_persona LIMIT 50`,
    [persona.email, persona.id_persona],
  )) as Fila[];
  if (!otras.length) return [];
  const visibles = await personas.visibles(
    manager,
    otras.map(({ id_persona }) => id_persona),
    actor,
  );
  if (!visibles.size) {
    return ['Ese correo también es de otra persona registrada. Si es la misma persona, pide a administración que lo revise.'];
  }
  const numeros = otras.map(({ id_persona }) => String(id_persona)).filter((id) => visibles.has(id)).slice(0, 5);
  const quienes = numeros.length === 1 ? `la persona ${numeros[0]}` : `las personas ${numeros.join(', ')}`;
  const mas = otras.length > numeros.length ? ' y otras' : '';
  return [`Ese correo también es de ${quienes}${mas}. Si es la misma persona, usa esa ficha en vez de tener dos.`];
}

/** Para una cuenta el correo sirve de entrada: si ya está registrado, se usa esa ficha. */
export async function exigirCorreoLibre(
  manager: EntityManager,
  email: unknown,
  { personas, actor }: Quien,
): Promise<void> {
  if (!email) return;
  const [otra] = (await manager.query(
    `SELECT id_persona FROM persona.persona WHERE LOWER(email) = LOWER($1) LIMIT 1`,
    [email],
  )) as Fila[];
  if (!otra) return;
  const laVe = (await personas.visibles(manager, [otra.id_persona], actor)).size > 0;
  throw new ErrorNegocio(
    HttpStatus.CONFLICT,
    laVe
      ? `Ese correo ya pertenece a la persona ${String(otra.id_persona)}. Dale acceso a esa ficha en vez de crear otra.`
      : 'Ese correo ya pertenece a otra persona registrada. Usa otro o pide a administración que lo revise.',
    { code: 'YA_EXISTE', field: 'email' },
  );
}
