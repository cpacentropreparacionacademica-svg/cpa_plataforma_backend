import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { conflicto, noEncontrado, sinTransicion, versionVieja } from '../agenda.errores';
import { AHORA } from '../servicios/citas.lectura';
import { MotorAgendaService } from '../servicios/motor-agenda.service';
import type { SesionAgenda } from '../servicios/sesion-agenda.service';
import type { TutorEstuvoDto } from './dto';
import { NO_ESTA, SesionCursoLectura } from './sesion-curso.lectura';
import { anotarMotivo, PAGADA } from './sesiones.repository';

const ESTUVO = 'TUTOR_ESTUVO';
const NO_ESTUVO = 'TUTOR_NO_ESTUVO';

/**
 * A una clase de curso no vino ningún alumno: coordinación responde si el tutor estuvo. Si estuvo, se le paga
 * completa y queda «Dictada», igual que si se marcara a mano. Si no, no se le paga y queda quién lo dijo y por qué.
 * Las dos respuestas se corrigen mientras la clase no esté liquidada.
 */
@Injectable()
export class TutorEstuvoService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly lectura: SesionCursoLectura,
  ) {}

  /** Las que esperan esa respuesta. */
  async pendientes(sesion: SesionAgenda) {
    const sesiones = await this.lectura.sinAlumnos(this.dataSource, sesion);
    return sesiones.filter(({ acciones, sin_tutor }) => acciones.includes(ESTUVO) && !sin_tutor);
  }

  anotar(sesion: SesionAgenda, id: string, cuerpo: TutorEstuvoDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.tutor-estuvo', solicitud, { id, ...cuerpo }, async ({ manager }) => {
      const { estuvo, motivo } = cuerpo;
      if (!/^[1-9]\d{0,17}$/.test(id)) throw noEncontrado(NO_ESTA);
      await manager.query(`SELECT 1 FROM servicios_educativos.clase_curso WHERE id_clase_curso = $1 FOR UPDATE`, [id]);
      if (!estuvo && !motivo) {
        throw new ErrorNegocio(400, 'Escribe por qué se anota que el tutor no estuvo.', {
          code: 'DATO_OBLIGATORIO',
          field: 'motivo',
        });
      }
      const clase = await this.lectura.una(manager, sesion, id);
      if (clase.version !== cuerpo.version) throw versionVieja(clase);
      if (clase.tutor && (clase.tutor as { id: string }).id === sesion.idTutor) {
        throw new ErrorNegocio(403, 'Es tu propia clase: tiene que confirmarlo otra persona.', {
          code: 'SEPARACION_DE_FUNCIONES',
        });
      }
      if (!clase.acciones.includes(estuvo ? ESTUVO : NO_ESTUVO)) {
        const [{ pagada }] = (await manager.query(
          `SELECT ${PAGADA('cc')} AS pagada FROM servicios_educativos.clase_curso cc WHERE cc.id_clase_curso = $1`,
          [id],
        )) as Array<{ pagada: boolean }>;
        if (pagada) throw conflicto('SESION_LIQUIDADA', 'Esta clase ya está en un pago al tutor: no se cambia.');
        throw sinTransicion(porQueNo(clase, estuvo));
      }
      await manager.query(
        `UPDATE servicios_educativos.clase_curso
            SET estado = CASE WHEN $2 THEN 'Dictada' WHEN estado = 'Dictada' THEN 'Programada' ELSE estado END, id_usuario_modificacion = $3
          WHERE id_clase_curso = $1`,
        [id, estuvo, sesion.idPersona],
      );
      await manager.query(`DELETE FROM servicios_educativos.clase_curso_sin_tutor WHERE id_clase_curso = $1`, [id]);
      if (!estuvo) {
        await manager.query(
          `INSERT INTO servicios_educativos.clase_curso_sin_tutor (id_clase_curso, id_tutor, motivo, id_usuario, momento)
           SELECT id_clase_curso, id_tutor, $2, $3, ${AHORA} AT TIME ZONE 'America/La_Paz'
             FROM servicios_educativos.clase_curso WHERE id_clase_curso = $1`,
          [id, motivo, sesion.idPersona],
        );
      }
      await anotarMotivo(manager, id, { tutor_estuvo: estuvo, ...(motivo && { motivo }) });
      return this.lectura.una(manager, sesion, id);
    });
  }
}

function porQueNo(
  { momento, estado, asistencia, sin_tutor: sinTutor }: Awaited<ReturnType<SesionCursoLectura['una']>>,
  estuvo: boolean,
): string {
  if (momento === 'CANCELADA') return 'Esta clase está cancelada.';
  if (!estuvo && sinTutor) return 'Ya estaba anotado que el tutor no estuvo.';
  if (estuvo && estado === 'Dictada') return 'Esta clase ya está dada: se le paga al tutor.';
  if (momento !== 'TERMINADA') return 'Esta clase todavía no termina.';
  if (asistencia.vinieron) return 'A esta clase vinieron alumnos: ya se le paga al tutor.';
  return 'Primero anota en la asistencia que no vino ningún alumno.';
}
