import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { esFechaValida } from '../../../common/utils/fecha-negocio.util';
import { conflicto, regla } from '../agenda.errores';
import { leerCurso } from '../cursos/curso-regla';
import { conVersion, fotoDeCursos } from '../cursos/deshacer-sesiones';
import { matriculasPorResolver } from '../cursos/por-resolver';
import { quitarSesiones } from '../cursos/quitar-sesiones';
import { ladoDe as ladoDeSesion, leerSesiones, SesionFila } from '../cursos/sesiones.repository';
import { diasEntre, sumarDias } from '../dominio/fechas';
import type { RangoDto, SuspenderDto } from '../dto/disponibilidad.dto';
import { AvisosTutorService } from './avisos-tutor.service';
import { ladoDe } from './cita-plan';
import { ClasesEnRangoService } from './clases-en-rango.service';
import { CitaFila, CitasRepository } from './citas.repository';
import { InicioAutomaticoService } from './inicio-automatico.service';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import { OperacionesService } from './operaciones.service';
import type { Db, SesionAgenda } from './sesion-agenda.service';

const MAXIMO_DIAS = 31;
export const SUSPENSION = 'SUSPENSION';

/**
 * Paro o feriado: cancela juntas, sin cargo para nadie, las clases y sesiones de curso de un día o un rango.
 * Primero se muestra cuáles son y se puede saltar algunas. Es una sola operación: se deshace entera.
 */
@Injectable()
export class SuspensionesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly repositorio: CitasRepository,
    private readonly clases: ClasesEnRangoService,
    private readonly inicio: InicioAutomaticoService,
    private readonly operaciones: OperacionesService,
    private readonly avisos: AvisosTutorService,
  ) {}

  /** Lo que se cancelaría, sin guardar nada. */
  revisar(rango: RangoDto) {
    return this.leer(this.dataSource, rango);
  }

  suspender(sesion: SesionAgenda, cuerpo: SuspenderDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'suspender', solicitud, { ...cuerpo }, async (turno) => {
      const hay = await this.leer(turno.manager, cuerpo);
      const quedan = (ids: Array<{ id: string }>, saltar: string[] | null | undefined) =>
        ids.map(({ id }) => id).filter((id) => !saltar?.includes(id));
      const citas = quedan(hay.citas, cuerpo.saltar_citas);
      const sesiones = quedan(hay.sesiones, cuerpo.saltar_sesiones);
      // Alguien agendó, movió o canceló después de que se mostró la lista: que la vuelva a ver.
      if (hay.revision !== cuerpo.revision) {
        throw conflicto('LISTA_CAMBIO', 'Las clases de esos días cambiaron. Revisa la lista otra vez.', { ...hay });
      }
      if (!citas.length && !sesiones.length)
        throw regla('REGLA_NO_CUMPLIDA', 'saltar_citas', 'No queda ninguna clase por cancelar.');
      if (sesiones.length && !sesion.puede('SERVICIOS_EDUCATIVOS.CLASE_CURSO.UPDATE')) {
        throw new ErrorNegocio(403, 'No tienes permiso para cancelar clases de cursos. Sáltalas.', {
          ...{ code: 'SIN_PERMISO', field: 'saltar_sesiones' },
        });
      }
      const antes = await this.cancelarCitas(turno, citas, cuerpo.detalle);
      const { cursos, quitadas } = await this.cancelarSesiones(turno, sesiones, cuerpo.detalle);
      const operacion = await this.operaciones.anotar(
        turno,
        'CANCELAR',
        antes.map((cita) => ({ id: cita.id_cita, antes: cita })),
        [],
        cursos,
      );
      await this.avisos.avisarCancelacion(turno, { CITA: antes.map(ladoDe), SESION: quitadas.map(ladoDeSesion) });
      const respuesta = await this.motor.respuesta(
        turno,
        operacion,
        citas,
        antes.map(({ id_serie }) => id_serie),
      );
      const porResolver = await matriculasPorResolver(
        turno.manager,
        cursos.map(({ id }) => id),
      );
      return {
        ...respuesta,
        matriculas_por_resolver: porResolver,
        canceladas: { citas: citas.length, sesiones: sesiones.length },
      };
    });
  }

  private async leer(db: Db, { desde, hasta }: RangoDto) {
    for (const [campo, fecha] of Object.entries({ desde, hasta })) {
      if (!esFechaValida(fecha)) throw regla('FECHA_INVALIDA', campo, 'Esa fecha no existe.');
    }
    if (hasta < desde) throw regla('REGLA_NO_CUMPLIDA', 'hasta', 'El último día es anterior al primero.');
    if (diasEntre(desde, hasta) >= MAXIMO_DIAS) {
      throw regla('REGLA_NO_CUMPLIDA', 'hasta', `Se suspenden como máximo ${MAXIMO_DIAS} días a la vez.`);
    }
    const hay = await this.clases.leer(db, { desde, hasta: sumarDias(hasta, 1) });
    return { ...hay, revision: createHash('sha256').update(JSON.stringify(hay)).digest('hex').slice(0, 24) };
  }

  private async cancelarCitas(turno: Turno, ids: string[], detalle: string): Promise<CitaFila[]> {
    const { manager, sesion } = turno;
    const antes: CitaFila[] = [];
    for (const cita of await this.repositorio.leer(manager, 'c.id_cita = ANY ($1::bigint[])', [ids])) {
      // La inició el reloj: ese día no se da.
      antes.push(cita.estado === 'EN_CURSO' ? await this.inicio.anular(turno, cita) : cita);
    }
    const despues = antes.map(
      (cita): CitaFila => ({
        ...{ ...cita, estado: 'CANCELADA', cancelacion_motivo: SUSPENSION, cancelacion_detalle: detalle },
        ...{ cancelacion_fuera_de_plazo: false, pago_tutor_cargo: null },
      }),
    );
    await this.repositorio.guardar(manager, sesion.idPersona, despues);
    return antes;
  }

  private async cancelarSesiones(turno: Turno, ids: string[], detalle: string) {
    const { manager } = turno;
    // Antes de la foto: si alguien está guardando un cambio en el curso, se espera y se ve ya hecho.
    await manager.query(
      `SELECT 1 FROM servicios_educativos.curso_version WHERE id_curso_version IN
         (SELECT id_curso_version FROM servicios_educativos.clase_curso WHERE id_clase_curso = ANY ($1::bigint[]))
        ORDER BY id_curso_version FOR UPDATE`,
      [ids],
    );
    const cursos = ids.length ? await fotoDeCursos(manager, ids) : [];
    const quitadas: SesionFila[] = [];
    for (const { id, sesiones } of cursos) {
      const curso = await leerCurso(manager, id, true);
      const todas = await leerSesiones(manager, id, true);
      const suyas = new Set(sesiones.map((una) => una.id));
      const estas = todas.filter((una) => suyas.has(una.id));
      if (curso) await quitarSesiones(turno, curso, todas, estas, detalle, true);
      quitadas.push(...estas);
    }
    return { cursos: cursos.length ? await conVersion(manager, cursos) : [], quitadas };
  }
}
