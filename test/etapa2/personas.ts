import { Entorno } from '../etapa1/entorno';
import { crearPersona, unico } from '../etapa1/datos';

/** Usuario con los roles dados. Su id sirve de token en `crearEntorno`. */
export async function crearUsuario(
  e: Entorno,
  roles: string[] = [],
  opciones: { superUsuario?: boolean; idPersona?: number } = {},
): Promise<number> {
  const id = opciones.idPersona ?? (await crearPersona(e, roles[0] ?? 'Persona'));
  await e.sql(
    `INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash, es_super_usuario)
     VALUES ($1, $2, 'x', $3)`,
    [id, unico('usuario'), opciones.superUsuario ?? false],
  );
  await e.sql(
    `INSERT INTO seguridad.usuario_rol (id_persona, id_rol)
     SELECT $1, id_rol FROM seguridad.rol WHERE codigo = ANY ($2::text[])`,
    [id, roles],
  );
  return id;
}

export async function crearFichaTutor(e: Entorno, idPersona: number): Promise<number> {
  const [ficha] = await e.sql(
    `INSERT INTO persona.persona_tutor (id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
     VALUES ($1, 45, 'SENIOR', 'UNIVERSITARIO') RETURNING id_tutor`,
    [idPersona],
  );
  return Number(ficha.id_tutor);
}
