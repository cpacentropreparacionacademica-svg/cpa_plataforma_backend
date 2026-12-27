import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { guardarAsistencia } from '../../tutoria/asistencia-curso';
import type { MarcaAsistenciaDto } from '../../tutoria/dto';
import { conflicto, noEncontrado } from '../agenda.errores';
import { AHORA } from '../servicios/citas.lectura';
import type { SesionAgenda } from '../servicios/sesion-agenda.service';
import { NO_ESTA, SesionCursoLectura } from './sesion-curso.lectura';
import { VIVA } from './sesiones.repository';

/** La asistencia que anota coordinación, de hoy o de un día anterior. */
@Injectable()
export class AsistenciaDeSesionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: SesionCursoLectura,
  ) {}

  async anotar(sesion: SesionAgenda, id: string, marcas: MarcaAsistenciaDto[]) {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const [clase] = /^[1-9]\d{0,17}$/.test(id)
          ? ((await manager.query(
              `SELECT ${VIVA('cc')} AS viva, cc.fecha > (SELECT ${AHORA})::date AS futura
                 FROM servicios_educativos.clase_curso cc
                WHERE cc.id_clase_curso = $1 AND cc.estado_registro IS NOT FALSE FOR NO KEY UPDATE`,
              [id],
            )) as Array<{ viva: boolean; futura: boolean }>)
          : [];
        if (!clase) throw noEncontrado(NO_ESTA);
        if (!clase.viva) throw conflicto('CLASE_CANCELADA', 'Esta clase está cancelada.');
        // Con un presente la clase se le paga al tutor: no se anota antes de darla.
        if (clase.futura) {
          throw conflicto('CLASE_FUERA_DE_FECHA', 'Esta clase todavía no llega: su asistencia se toma ese día.');
        }
        await guardarAsistencia(manager, id, marcas, sesion.idPersona);
        return this.lectura.una(manager, sesion, id);
      });
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
  }
}
