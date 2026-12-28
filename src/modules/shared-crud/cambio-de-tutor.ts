import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { Envoltura } from '../../common/repositories/crud.repository';
import { AvisosTutorService, type Lado } from '../agenda/servicios/avisos-tutor.service';
import { LADO } from '../agenda/cursos/sesiones.repository';
import { AHORA } from '../agenda/servicios/citas.lectura';
import type { ResourceConfig } from '../resource-registry';

interface Clase extends Lado {
  curso: string;
  viva: boolean;
  /** Cancelada, pasada a otra fecha o dada de baja: ese día no se da. */
  quitada: boolean;
}

/** Editar una clase de curso como registro avisa a los tutores igual que cambiarla en el calendario. */
@Injectable()
export class CambioDeTutor {
  constructor(private readonly avisos: AvisosTutorService) {}

  /** Lo que rodea al guardado, en su misma transacción. Nada para los demás registros. */
  alEditar(resource: ResourceConfig, ids: Array<Record<string, unknown>>, autor?: string): Envoltura | undefined {
    if (resource.key !== 'clase_curso') return undefined;
    const clases = ids.map(({ id_clase_curso }) => String(id_clase_curso)).filter((id) => /^[1-9]\d{0,17}$/.test(id));
    return async (manager, guardar) => {
      // Antes de leer: así nadie la cambia entre la lectura y el guardado.
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const antes = new Map((await this.leer(manager, clases)).map((clase) => [clase.id, clase]));
      const guardado = await guardar();
      await this.avisar(manager, antes, await this.leer(manager, clases), autor);
      return guardado;
    };
  }

  /** Las que se registran sueltas: para su tutor son nuevas. */
  alCrear(resource: ResourceConfig, autor?: string): Envoltura | undefined {
    if (resource.key !== 'clase_curso') return undefined;
    return async (manager, guardar) => {
      const guardado = await guardar();
      const filas = [guardado].flat() as Array<Record<string, unknown>>;
      const creadas = await this.leer(
        manager,
        filas.map(({ id_clase_curso }) => String(id_clase_curso)),
      );
      await this.avisar(manager, new Map(), creadas, autor);
      return guardado;
    };
  }

  private async avisar(manager: EntityManager, antes: Map<string, Clase>, quedan: Clase[], autor = '0') {
    const pasan = quedan.flatMap((despues) => {
      const previa = antes.get(despues.id) ?? { ...despues, tutor: null };
      // La que vuelve con el mismo tutor va aparte, con `vuelven`.
      if (!despues.viva || (previa.tutor === despues.tutor && !previa.viva)) return [];
      return [{ curso: despues.curso, antes: previa.viva ? previa : { ...previa, tutor: null }, despues }];
    });
    // A quien la tenía, aunque al cancelarla se le haya cambiado el tutor.
    const canceladas = quedan.flatMap(({ id, quitada }) => {
      const previa = antes.get(id);
      return quitada && previa?.viva ? [previa] : [];
    });
    // Si vuelve con otro tutor, para ese es una clase nueva.
    const vuelven = quedan.filter(({ id, viva, tutor }) => {
      const previa = antes.get(id);
      return viva && previa?.quitada && previa.tutor === tutor;
    });
    if (!pasan.length && !canceladas.length && !vuelven.length) return;
    const [{ ahora }] = (await manager.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const quien = { manager, ahora, sesion: { idPersona: autor } };
    await this.avisos.avisarCancelacion(quien, { SESION: canceladas });
    await this.avisos.avisarCancelacion(quien, { SESION: vuelven }, 'VUELVEN');
    // Un aviso habla de un solo curso.
    for (const curso of new Set(pasan.map((pasa) => pasa.curso))) {
      const suyas = pasan.filter((pasa) => pasa.curso === curso);
      await this.avisos.avisar(quien, 'SESION', suyas);
    }
  }

  private leer(manager: EntityManager, ids: string[]): Promise<Clase[]> {
    return manager.query(
      `SELECT ${LADO}, id_curso_version::text AS curso,
              estado_registro IS NOT FALSE AND estado NOT IN ('Cancelada', 'Reprogramada', 'Dictada') AS viva,
              estado_registro IS FALSE OR estado IN ('Cancelada', 'Reprogramada') AS quitada
         FROM servicios_educativos.clase_curso WHERE id_clase_curso = ANY ($1::bigint[]) ORDER BY id_clase_curso`,
      [ids],
    ) as Promise<Clase[]>;
  }
}
