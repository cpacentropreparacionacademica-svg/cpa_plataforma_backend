import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { AlcanceTutor } from '../../common/propiedad/alcance-tutor';
import { RecursoPropioService } from '../../common/propiedad/recurso-propio.service';
import { toHttpDatabaseException } from '../../common/utils/database-error.util';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { MarcaAsistenciaDto } from './dto';
import { MIS_CLASES, MIS_CLASES_CURSO, MIS_ESTUDIANTES, MIS_PAGOS } from './recursos-propios';

type Fila = Record<string, unknown>;

const conflicto = (mensaje: string, code: string) => new ErrorNegocio(HttpStatus.CONFLICT, mensaje, { code });

/** Lo que el tutor hace con lo suyo. Leer es de `RecursoPropioService`. */
@Injectable()
export class TutoriaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly propios: RecursoPropioService,
  ) {}

  async resumen(alcance: AlcanceTutor) {
    const hoy = hoyLaPaz();
    const [clasesHoy, abiertas, clasesDelMes, cursosHoy, estudiantes, pagosPorCobrar] = await Promise.all([
      this.propios.contar(MIS_CLASES, alcance, { desde: hoy, hasta: hoy }),
      this.propios.contar(MIS_CLASES, alcance, { estado: 'ABIERTA' }),
      this.propios.contar(MIS_CLASES, alcance, { desde: `${hoy.slice(0, 8)}01`, hasta: hoy, estado: 'CERRADA' }),
      this.propios.contar(MIS_CLASES_CURSO, alcance, { desde: hoy, hasta: hoy }),
      this.propios.contar(MIS_ESTUDIANTES, alcance),
      this.propios.contar(MIS_PAGOS, alcance, { estado: 'APROBADO' }),
    ]);
    return {
      clases_hoy: clasesHoy,
      clases_abiertas: abiertas,
      clases_cerradas_mes: clasesDelMes,
      clases_curso_hoy: cursosHoy,
      estudiantes,
      pagos_por_cobrar: pagosPorCobrar,
    };
  }

  /** La hora la pone el servidor: el tutor no decide cuánto duró su clase. */
  cerrarClase(alcance: AlcanceTutor, id: string): Promise<Fila> {
    return this.enTransaccion(async (manager) => {
      // El turno de la agenda va antes que la fila, como en el parte.
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const clase = await this.propios.exigirParaEscribir(manager, MIS_CLASES, alcance, id);
      if (clase.estado !== 'ABIERTA') throw conflicto('Esta clase ya no está abierta.', 'CLASE_NO_ABIERTA');
      const [{ a_tiempo, empezada }] = (await manager.query(
        `SELECT LOCALTIMESTAMP <= servicios_educativos.fn_limite_de_la_clase(hora_llegada) AS a_tiempo, hora_llegada < LOCALTIMESTAMP AS empezada
           FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`,
        [id],
      )) as Array<{ a_tiempo: boolean; empezada: boolean }>;
      if (!a_tiempo || !empezada) {
        throw conflicto(
          'Solo puedes cerrar una clase el mismo día y después de su hora de inicio. Pide a coordinación que la corrija.',
          'CLASE_FUERA_DE_FECHA',
        );
      }
      await manager.query(
        `UPDATE servicios_educativos.clase_por_hora
            SET estado_operativo = 'CERRADA', hora_salida = LOCALTIMESTAMP(0), id_usuario_modificacion = $2
          WHERE id_clase = $1`,
        [id, alcance.idPersona],
      );
      return this.propios.obtener(MIS_CLASES, alcance, id, manager);
    });
  }

  async asistencia(alcance: AlcanceTutor, idClaseCurso: string): Promise<Fila[]> {
    await this.propios.obtener(MIS_CLASES_CURSO, alcance, idClaseCurso);
    return this.listaDeAsistencia(this.dataSource, idClaseCurso);
  }

  registrarAsistencia(alcance: AlcanceTutor, idClaseCurso: string, marcas: MarcaAsistenciaDto[]): Promise<Fila[]> {
    return this.enTransaccion(async (manager) => {
      const clase = await this.propios.exigirParaEscribir(manager, MIS_CLASES_CURSO, alcance, idClaseCurso);
      if (clase.estado === 'Cancelada') throw conflicto('Esta clase está cancelada.', 'CLASE_CANCELADA');
      // Con un presente la sesión se le paga: no se anota antes de darla ni otro día.
      if (clase.momento_asistencia === 'FUTURA')
        throw conflicto('Esta clase todavía no llega: su asistencia se toma ese día.', 'CLASE_FUERA_DE_FECHA');
      if (clase.momento_asistencia !== 'ABIERTA') {
        const mensaje = 'El día de esta clase ya pasó: pide a coordinación que registre la asistencia.';
        throw conflicto(mensaje, 'ASISTENCIA_VENCIDA');
      }
      const inscritos = new Set(
        (await this.listaDeAsistencia(manager, idClaseCurso)).map((f) => Number(f.id_estudiante)),
      );
      marcas.forEach((marca, index) => {
        if (inscritos.has(marca.id_estudiante)) return;
        throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'El estudiante no está inscrito en este curso.', {
          code: 'NO_ENCONTRADO',
          field: 'id_estudiante',
          index,
        });
      });
      for (const marca of marcas) {
        await manager.query(
          `INSERT INTO servicios_educativos.asistencia_clase_curso
             (id_clase_curso, id_estudiante, estado_asistencia, hora_marcacion, observaciones, estado_registro, id_usuario)
           VALUES ($1, $2, $3, LOCALTIMESTAMP(0), $4, true, $5)
           ON CONFLICT (id_clase_curso, id_estudiante) DO UPDATE
             SET estado_asistencia = EXCLUDED.estado_asistencia, observaciones = EXCLUDED.observaciones,
                 hora_marcacion = EXCLUDED.hora_marcacion, estado_registro = true, id_usuario_modificacion = $5`,
          [idClaseCurso, marca.id_estudiante, marca.estado_asistencia, marca.observaciones ?? null, alcance.idPersona],
        );
      }
      return this.listaDeAsistencia(manager, idClaseCurso);
    });
  }

  /** Clases que componen un pago propio, sin datos de cobro al estudiante. */
  async pago(alcance: AlcanceTutor, id: string): Promise<Fila> {
    const pago = await this.propios.obtener(MIS_PAGOS, alcance, id);
    const clases = (await this.dataSource.query(
      `SELECT d.id_clase, ci.numero AS numero_clase, d.concepto,
              to_char(COALESCE(c.hora_llegada, ci.inicio, k.fecha + k.hora_inicio_real), 'YYYY-MM-DD"T"HH24:MI:SS') AS hora_llegada,
              to_char(COALESCE(c.hora_salida, k.fecha + k.hora_fin_real), 'YYYY-MM-DD"T"HH24:MI:SS') AS hora_salida,
              COALESCE(m.nombre, cv.nombre_version) AS materia, cv.nombre_version AS curso,
              d.horas_pasadas AS horas, d.segundos, d.tarifa_hora_aplicada AS tarifa_hora, d.importe
         FROM contabilidad.pago_tutor_detalle d
         LEFT JOIN servicios_educativos.clase_por_hora c ON c.id_clase = d.id_clase
         LEFT JOIN servicios_educativos.cita ci ON ci.id_cita = d.id_cita
         LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = COALESCE(ci.id_materia_tree, c.id_materia_tree)
         LEFT JOIN servicios_educativos.clase_curso k ON k.id_clase_curso = d.id_clase_curso
         LEFT JOIN servicios_educativos.curso_version cv ON cv.id_curso_version = k.id_curso_version
        WHERE d.id_pago_tutor = $1 AND COALESCE(ci.id_tutor, c.id_tutor, k.id_tutor) = $2 ORDER BY 4, d.id_pago_tutor_detalle`,
      [id, alcance.idTutor],
    )) as Fila[];
    return { ...pago, clases };
  }

  /** Inscritos activos, más quienes ya tenían asistencia tomada. */
  private listaDeAsistencia(db: Pick<EntityManager, 'query'>, idClaseCurso: string): Promise<Fila[]> {
    return db.query(
      `SELECT p.id_persona AS id_estudiante, CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre,
              a.estado_asistencia, a.observaciones, to_char(a.hora_marcacion, 'YYYY-MM-DD"T"HH24:MI:SS') AS hora_marcacion
         FROM servicios_educativos.clase_curso cc
         JOIN persona.persona p ON p.id_persona IN (
           SELECT i.id_estudiante FROM servicios_educativos.inscripcion_curso i
            WHERE i.id_curso_version = cc.id_curso_version AND i.estado = 'ACTIVA'
              AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo'
           UNION
           SELECT x.id_estudiante FROM servicios_educativos.asistencia_clase_curso x
            WHERE x.id_clase_curso = cc.id_clase_curso AND x.estado_registro IS NOT FALSE)
         LEFT JOIN servicios_educativos.asistencia_clase_curso a
           ON a.id_clase_curso = cc.id_clase_curso AND a.id_estudiante = p.id_persona AND a.estado_registro IS NOT FALSE
        WHERE cc.id_clase_curso = $1
        ORDER BY 2, 1`,
      [idClaseCurso],
    );
  }

  private async enTransaccion<T>(trabajo: (manager: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction(trabajo);
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
  }
}
