import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { conflicto, noEncontrado, sinTransicion, versionVieja } from '../agenda.errores';
import { MotorAgendaService } from '../servicios/motor-agenda.service';
import type { SesionAgenda } from '../servicios/sesion-agenda.service';
import type { TutorEstuvoDto } from './dto';
import { NO_ESTA, SesionCursoLectura } from './sesion-curso.lectura';
import { anotarMotivo, PAGADA } from './sesiones.repository';

const POR_CONFIRMAR = 'TUTOR_ESTUVO';
const CONFIRMADA = 'TUTOR_NO_ESTUVO';

/**
 * A una clase de curso no vino ningún alumno, pero el tutor sí: se le paga completa cuando coordinación lo
 * confirma. Queda «Dictada», igual que si se marcara a mano, y se puede quitar mientras no esté liquidada.
 */
@Injectable()
export class TutorEstuvoService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly lectura: SesionCursoLectura,
  ) {}

  /** Las que esperan esa confirmación. */
  async pendientes(sesion: SesionAgenda) {
    const sesiones = await this.lectura.sinAlumnos(this.dataSource, sesion);
    return sesiones.filter(({ acciones }) => acciones.includes(POR_CONFIRMAR));
  }

  anotar(sesion: SesionAgenda, id: string, cuerpo: TutorEstuvoDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.tutor-estuvo', solicitud, { id, ...cuerpo }, async ({ manager }) => {
      const { estuvo, motivo } = cuerpo;
      if (!/^[1-9]\d{0,17}$/.test(id)) throw noEncontrado(NO_ESTA);
      await manager.query(`SELECT 1 FROM servicios_educativos.clase_curso WHERE id_clase_curso = $1 FOR UPDATE`, [id]);
      const clase = await this.lectura.una(manager, sesion, id);
      if (clase.version !== cuerpo.version) throw versionVieja(clase);
      if (clase.tutor && (clase.tutor as { id: string }).id === sesion.idTutor) {
        throw new ErrorNegocio(403, 'Es tu propia clase: tiene que confirmarlo otra persona.', {
          code: 'SEPARACION_DE_FUNCIONES',
        });
      }
      if (!clase.acciones.includes(estuvo ? POR_CONFIRMAR : CONFIRMADA)) {
        const [{ pagada }] = (await manager.query(
          `SELECT ${PAGADA('cc')} AS pagada FROM servicios_educativos.clase_curso cc WHERE cc.id_clase_curso = $1`,
          [id],
        )) as Array<{ pagada: boolean }>;
        if (pagada) throw conflicto('SESION_LIQUIDADA', 'Esta clase ya está en un pago al tutor: no se cambia.');
        throw sinTransicion(porQueNo(clase, estuvo));
      }
      await manager.query(
        `UPDATE servicios_educativos.clase_curso SET estado = $2, id_usuario_modificacion = $3 WHERE id_clase_curso = $1`,
        [id, estuvo ? 'Dictada' : 'Programada', sesion.idPersona],
      );
      await anotarMotivo(manager, id, { tutor_estuvo: estuvo, ...(motivo && { motivo }) });
      return this.lectura.una(manager, sesion, id);
    });
  }
}

function porQueNo(
  { momento, estado, asistencia }: Awaited<ReturnType<SesionCursoLectura['una']>>,
  estuvo: boolean,
): string {
  if (momento === 'CANCELADA') return 'Esta clase está cancelada.';
  if (!estuvo) return 'Esta clase no se había confirmado así.';
  if (estado === 'Dictada') return 'Esta clase ya está dada: se le paga al tutor.';
  if (momento !== 'TERMINADA') return 'Esta clase todavía no termina.';
  if (asistencia.vinieron) return 'A esta clase vinieron alumnos: ya se le paga al tutor.';
  return 'Primero anota en la asistencia que no vino ningún alumno.';
}
