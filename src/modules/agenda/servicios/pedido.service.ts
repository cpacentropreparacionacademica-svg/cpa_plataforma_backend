import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { esFechaValida } from '../../../common/utils/fecha-negocio.util';
import { normalizarMotivoClase } from '../../../common/utils/motivo-clase.util';
import { MIS_ESTUDIANTES } from '../../tutoria/recursos-propios';
import { falta, regla } from '../agenda.errores';
import { aMinutos, diasEntre, fechasDeSerie, sumarDias, terminaDe } from '../dominio/fechas';
import type { Plan, Reglas, Repeticion } from '../dominio/tipos';
import type { CambiosCitaAgendaDto } from '../dto/citas.dto';
import type { Db, SesionAgenda } from './sesion-agenda.service';

const PASO_MINUTOS = 15;
/** Un año mal tecleado (2062) no debe llenar la agenda de nadie. */
const MAXIMO_DIAS_ADELANTE = 740;

const ACTIVO = (columna: string) => `LOWER(COALESCE(${columna}, 'activo')) = 'activo'`;

/** Comprueba lo que llega antes de mirar la agenda: fechas, horas, topes y referencias. */
@Injectable()
export class PedidoService {
  fechaReal(fecha: string, field: string, hoy: string): string {
    if (esFechaValida(fecha) && fecha >= '2000-01-01' && diasEntre(hoy, fecha) <= MAXIMO_DIAS_ADELANTE) return fecha;
    throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `La fecha ${fecha} no parece correcta: revisa el día y el año.`, {
      code: 'FECHA_INVALIDA',
      field,
    });
  }

  fechas(primera: string, repeticion: Repeticion | null | undefined, reglas: Reglas, hoy: string): string[] {
    if (!repeticion) return [primera];
    const { serie_max_dias: maximoDias, serie_max_clases: maximoClases } = reglas;
    const { fin, tras } = terminaDe(repeticion);
    if (!fin && !tras) throw falta('hasta', 'Elige cuándo termina.');
    if (fin && tras) {
      const mensaje = 'Elige una fecha o un número de clases, no las dos.';
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, { code: 'DATO_INVALIDO', field: 'termina' });
    }
    if (fin) {
      this.fechaReal(fin, 'hasta', hoy);
      if (fin < primera) throw regla('REGLA_NO_CUMPLIDA', 'hasta', 'La repetición termina antes de empezar.');
      if (diasEntre(primera, fin) > maximoDias) {
        throw regla('SERIE_MUY_LARGA', 'hasta', `La repetición no puede pasar de ${maximoDias} días.`);
      }
    }
    const field = tras ? 'tras' : 'hasta';
    const muchas = (clases: number) =>
      regla('SERIE_MUY_LARGA', field, `Son ${clases} clases y el máximo es ${maximoClases}.`);
    if (tras && tras > maximoClases) throw muchas(tras);
    const fechas = fechasDeSerie(primera, repeticion, sumarDias(primera, maximoDias));
    if (fechas.length > maximoClases) throw muchas(fechas.length);
    if (tras && fechas.length < tras) {
      const mensaje = `Con esos días, la repetición pasaría de ${maximoDias} días. Baja el número de clases.`;
      throw regla('SERIE_MUY_LARGA', field, mensaje);
    }
    return fechas;
  }

  horario({ inicio, fin }: Pick<Plan, 'inicio' | 'fin'>, reglas: Reglas): void {
    const fuera = (field: string, mensaje: string) => regla('FUERA_DE_HORARIO', field, mensaje);
    if (inicio % PASO_MINUTOS || fin % PASO_MINUTOS) {
      throw fuera(inicio % PASO_MINUTOS ? 'hora_inicio' : 'hora_fin', 'Las horas van de 15 en 15 minutos.');
    }
    if (fin <= inicio) throw fuera('hora_fin', 'La clase debe terminar después de empezar.');
    const { hora_apertura, hora_cierre, duracion_minima_minutos: minima, duracion_maxima_minutos: maxima } = reglas;
    if (inicio < aMinutos(hora_apertura)) throw fuera('hora_inicio', `El centro abre a las ${hora_apertura}.`);
    if (fin > aMinutos(hora_cierre)) throw fuera('hora_fin', `El centro cierra a las ${hora_cierre}.`);
    if (fin - inicio < minima) throw fuera('hora_fin', `Una clase dura al menos ${minima} minutos.`);
    if (fin - inicio > maxima) throw fuera('hora_fin', `Una clase dura como máximo ${maxima / 60} horas.`);
  }

  motivo(valor: string | undefined): string {
    const motivo = normalizarMotivoClase(valor);
    if (!motivo) throw falta('motivo', 'Elige el motivo de la clase.');
    return motivo;
  }

  /**
   * Existen, están activos y, por la puerta del tutor, los alumnos son suyos.
   */
  async referencias(
    db: Db,
    sesion: SesionAgenda,
    {
      tutores = [],
      aula,
      materia,
      alumnos = [],
    }: { tutores?: string[]; aula?: string; materia?: string; alumnos?: string[] },
  ): Promise<void> {
    const [fila] = (await db.query(
      `SELECT (SELECT ARRAY_AGG(id_tutor::text) FROM persona.persona_tutor
                WHERE id_tutor = ANY ($1::bigint[]) AND estado_registro IS NOT FALSE) AS tutores,
              $2::bigint IS NULL OR EXISTS (SELECT 1 FROM infraestructura.espacio
                WHERE id_espacio = $2 AND tipo = 'AULA' AND ${ACTIVO('estado_registro')}) AS aula,
              $3::bigint IS NULL OR EXISTS (SELECT 1 FROM servicios_educativos.materia_tree
                WHERE id_tree = $3 AND estado_registro IS NOT FALSE) AS materia`,
      [tutores, aula ?? null, materia ?? null],
    )) as Array<{ tutores: string[] | null; aula: boolean; materia: boolean }>;
    const noExiste = (field: string, mensaje: string, index?: number) =>
      regla('REFERENCIA_INEXISTENTE', field, mensaje, index);
    if (tutores.some((id) => !fila.tutores?.includes(id)))
      throw noExiste('id_tutor', 'Ese tutor no existe o está inactivo.');
    if (!fila.aula) throw noExiste('id_aula', 'Esa aula no existe o está inactiva.');
    if (!fila.materia) throw noExiste('id_materia', 'Esa materia no existe o está inactiva.');

    if (alumnos.length) {
      const validos = new Set(
        (
          (await db.query(
            `SELECT pe.id_persona::text AS id FROM ${MIS_ESTUDIANTES.desde}
              WHERE pe.id_persona = ANY ($2::bigint[])
                AND ${sesion.soloLoMio ? MIS_ESTUDIANTES.pertenece : 'pe.estado_registro IS NOT FALSE AND $1::bigint IS NULL'}`,
            [sesion.soloLoMio ? sesion.idTutor : null, alumnos],
          )) as Array<{ id: string }>
        ).map(({ id }) => id),
      );
      const index = alumnos.findIndex((id) => !validos.has(id));
      if (index >= 0) throw noExiste('alumnos', 'Uno de los alumnos no existe, está inactivo o no es tuyo.', index);
    }
  }

  /** Todo lo que hace falta para crear, o el primer campo que falta. */
  completo(cuerpo: CambiosCitaAgendaDto, idTutor: string | null) {
    const { id_materia, id_aula, alumnos, fecha, hora_inicio, hora_fin } = cuerpo;
    if (!idTutor) throw falta('id_tutor', 'Elige el tutor.');
    if (!id_materia) throw falta('id_materia', 'Elige la materia.');
    if (!id_aula) throw falta('id_aula', 'Elige el aula.');
    if (!alumnos?.length) throw falta('alumnos', 'Elige al menos un alumno.');
    if (!fecha) throw falta('fecha', 'Indica la fecha de la clase.');
    if (!hora_inicio) throw falta('hora_inicio', 'Indica a qué hora empieza.');
    if (!hora_fin) throw falta('hora_fin', 'Indica a qué hora termina.');
    return {
      idTutor,
      idMateria: id_materia,
      idAula: id_aula,
      alumnos,
      fecha,
      inicio: aMinutos(hora_inicio),
      fin: aMinutos(hora_fin),
    } satisfies Plan;
  }
}
