import { HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { leerIdTutorial, leerProgreso, ProgresoTutorial } from './progreso-tutorial';

/** El catálogo tiene pocas decenas. El tope evita que una sesión llene la tabla. */
export const MAXIMO_TUTORIALES = 200;

/** Clave del turno por persona; las de dinero usan otras (3702). */
const TURNO_TUTORIALES = 4701;

const COLUMNAS = `tutorial_id, version, estado, paso_actual_id, paso_actual_indice, fecha_inicio, fecha_fin,
  fecha_ultima_interaccion, repeticiones`;

/** Avance en los tutoriales. El usuario es siempre el de la sesión: nunca llega por parámetro. */
@Injectable()
export class OnboardingService {
  constructor(private readonly db: DataSource) {}

  async listar(usuario: string | undefined): Promise<ProgresoTutorial[]> {
    return this.db.query(
      `SELECT ${COLUMNAS} FROM seguridad.tutorial_progreso WHERE id_persona = $1 ORDER BY tutorial_id`,
      [exigirUsuario(usuario)],
    );
  }

  async guardar(usuario: string | undefined, tutorialId: string, cuerpo: unknown): Promise<ProgresoTutorial> {
    const idPersona = exigirUsuario(usuario);
    const p = leerProgreso(tutorialId, cuerpo);
    const filas = await this.db.transaction(async (manager) => {
      // Un turno por persona: sin él, muchos envíos a la vez contarían lo mismo y pasarían el tope.
      await manager.query(`SELECT pg_advisory_xact_lock($1, hashtext($2))`, [TURNO_TUTORIALES, idPersona]);
      return (await manager.query(
        `INSERT INTO seguridad.tutorial_progreso AS t (id_persona, ${COLUMNAS})
       SELECT $1::bigint, $2::text, $3, $4, $5, $6::int, $7::timestamptz, $8::timestamptz, $9::timestamptz, $10::int
        WHERE EXISTS (SELECT 1 FROM seguridad.tutorial_progreso WHERE id_persona = $1 AND tutorial_id = $2)
           OR (SELECT count(*) FROM seguridad.tutorial_progreso WHERE id_persona = $1) < ${MAXIMO_TUTORIALES}
       ON CONFLICT (id_persona, tutorial_id) DO UPDATE
         SET version = EXCLUDED.version, estado = EXCLUDED.estado, paso_actual_id = EXCLUDED.paso_actual_id,
             paso_actual_indice = EXCLUDED.paso_actual_indice, fecha_inicio = EXCLUDED.fecha_inicio,
             fecha_fin = EXCLUDED.fecha_fin, fecha_ultima_interaccion = EXCLUDED.fecha_ultima_interaccion,
             repeticiones = EXCLUDED.repeticiones
       RETURNING ${COLUMNAS}`,
        [
          idPersona,
          p.tutorial_id,
          p.version,
          p.estado,
          p.paso_actual_id,
          p.paso_actual_indice,
          p.fecha_inicio,
          p.fecha_fin,
          p.fecha_ultima_interaccion,
          p.repeticiones,
        ],
      )) as ProgresoTutorial[];
    });
    if (filas[0]) return filas[0];
    throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'Ya se guardó el máximo de tutoriales por persona.', {
      code: 'REGLA_NO_CUMPLIDA',
      field: 'tutorial_id',
    });
  }

  /** Sin `tutorialId` reinicia todos. Repetirlo no es un error. */
  async reiniciar(usuario: string | undefined, tutorialId?: string): Promise<void> {
    const idPersona = exigirUsuario(usuario);
    if (tutorialId === undefined) {
      await this.db.query(`DELETE FROM seguridad.tutorial_progreso WHERE id_persona = $1`, [idPersona]);
      return;
    }
    await this.db.query(`DELETE FROM seguridad.tutorial_progreso WHERE id_persona = $1 AND tutorial_id = $2`, [
      idPersona,
      leerIdTutorial(tutorialId),
    ]);
  }
}

function exigirUsuario(usuario: string | undefined): string {
  if (!usuario) throw new UnauthorizedException('Usuario no autenticado.');
  return usuario;
}
