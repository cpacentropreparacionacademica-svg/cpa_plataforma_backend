import { Injectable } from '@nestjs/common';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { conflicto, hoyDe } from '../../cobros/cobros.comun';
import { grupoDe } from '../dominio/grupo';
import { RegistroService } from '../registro.service';
import { tomarMatricula } from './acuerdo';
import { salirDelGrupo } from './ingreso';
import { cursoAbierto, lugar } from './lugar-en-curso';
import { avisosDeHorario } from './otras-clases';

/** Pasar a un alumno a otro grupo del mismo curso y precio: es la misma matrícula, con su mismo cobro. */
@Injectable()
export class CambioDeGrupoService {
  constructor(private readonly registro: RegistroService) {}

  async cambiar(id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    const contenido = { ...(datos as Record<string, unknown>), id_inscripcion: id };
    const data = await this.registro.ejecutar(
      'matricula.cambiar-grupo',
      contenido,
      solicitud,
      async (tarea, cuerpo) => {
        const { manager } = tarea;
        await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
        const idCurso = cuerpo.idObligatorio('id_curso_version', 'Elige el grupo al que pasa.');
        const motivo = cuerpo.textoObligatorio('motivo', 200, 'Escribe por qué cambia de grupo.');
        const matricula = await tomarMatricula(tarea, id);
        const { estudiante, id_estudiante: idEstudiante, id_curso_version: deGrupo } = matricula;
        if (matricula.estado !== 'ACTIVA') {
          throw conflicto('TRANSICION_NO_PERMITIDA', `${estudiante} ya no está activo en este curso.`);
        }
        if (idCurso === deGrupo)
          throw cuerpo.error('id_curso_version', 'Ya está en ese grupo.', 'REGLA_NO_CUMPLIDA', 422);
        const hoy = await hoyDe(manager);
        const curso = await cursoAbierto(tarea, cuerpo, idCurso, hoy);
        const [{ mismo, estuvo, de_antes: deAntes }] = (await manager.query(
          `SELECT COUNT(DISTINCT v.id_producto_educativo) = 1 AS mismo,
                EXISTS (SELECT 1 FROM servicios_educativos.inscripcion_curso i WHERE i.id_curso_version = $1 AND i.id_estudiante = $3
                           AND NOT (i.estado = 'ACTIVA' AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo')) AS estuvo,
                NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_inscripcion = $4 AND d.estado <> 'RETIRADA')
                  AND EXISTS (SELECT 1 FROM contabilidad.transaccion_detalle_venta t WHERE t.id_cliente = $3 AND t.id_curso_version = $2
                                 AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = t.id_transaccion)) AS de_antes
           FROM servicios_educativos.curso_version v WHERE v.id_curso_version IN ($1, $2)`,
          [idCurso, deGrupo, idEstudiante, id],
        )) as Array<{ mismo: boolean; estuvo: boolean; de_antes: boolean }>;
        if (deAntes) {
          const mensaje = `El cobro de ${estudiante} se registró antes, a nombre de este grupo: no se puede pasar con él.`;
          throw conflicto('COBRO_ANTERIOR', mensaje);
        }
        const precio = curso.precio === null ? null : Number(curso.precio);
        const anterior = matricula.precio_del_curso === null ? null : Number(matricula.precio_del_curso);
        if (!mismo || precio !== anterior) {
          const porque = mismo ? 'Ese grupo tiene otro precio' : 'Ese grupo es de otro curso';
          const mensaje = `${porque}: anula esta matrícula, o dale de baja, y matricúlalo de nuevo.`;
          throw cuerpo.error('id_curso_version', mensaje, 'OTRO_CURSO_O_PRECIO', 422);
        }
        if (estuvo) {
          const mensaje = `${estudiante} ya estuvo en ese grupo y salió: matricúlalo otra vez ahí.`;
          throw cuerpo.error('id_curso_version', mensaje, 'YA_ESTUVO_EN_EL_GRUPO', 409);
        }
        const inscritos = await lugar(tarea, cuerpo, { idCurso, idEstudiante, estudiante, cupo: Number(curso.cupo) });
        await salirDelGrupo(manager, id);
        await manager.query(
          `SELECT set_config('cpa.matricula_grupo', 'si', true), set_config('cpa.motivo', $1, true)`,
          [motivo],
        );
        await manager.query(
          `UPDATE servicios_educativos.inscripcion_curso SET id_curso_version = $2, grupo_desde = $3 WHERE id_inscripcion = $1`,
          [id, idCurso, hoy],
        );
        await manager.query(`SELECT set_config('cpa.matricula_grupo', '', true)`);
        return {
          ...{ id_inscripcion: id, estudiante, curso: curso.nombre },
          grupo: grupoDe(String(curso.nombre), String(curso.nombre_version)),
          lugares_libres: Number(curso.cupo) - inscritos - 1,
          avisos: await avisosDeHorario(manager, idCurso, idEstudiante),
        };
      },
    );
    return { success: true, message: `${data.estudiante} pasó a ${data.grupo}. Su cobro no cambió.`, data };
  }
}
