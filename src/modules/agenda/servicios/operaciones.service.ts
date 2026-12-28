import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { conflicto, noEncontrado } from '../agenda.errores';
import { CursoAntes, revivirSesiones } from '../cursos/deshacer-sesiones';
import { ladoDe as ladoDeSesion, leerSesiones } from '../cursos/sesiones.repository';
import { UnionCobro } from '../union-cobro';
import { AvisosTutorService } from './avisos-tutor.service';
import { ladoDe, planDe } from './cita-plan';
import { AHORA } from './citas.lectura';
import { CitaFila, CitasRepository, SerieFila } from './citas.repository';
import { InicioAutomaticoService } from './inicio-automatico.service';
import { MotorAgendaService, Operacion, Turno } from './motor-agenda.service';
import { OcupacionService } from './ocupacion.service';
import { ReglasService } from './reglas.service';
import type { SesionAgenda } from './sesion-agenda.service';

interface Antes {
  /** `antes` nulo: la operación la creó. `version`: en la que quedó al terminar. */
  citas: Array<{ id: string; version: number; antes: CitaFila | null }>;
  series: SerieFila[];
  /** Los cursos a los que se les canceló alguna clase. */
  cursos?: CursoAntes[];
}

type Tipo = 'CREAR' | 'CAMBIAR' | 'CANCELAR' | 'REPROGRAMAR';

const no = (mensaje: string, datos?: Record<string, unknown>) => conflicto('NO_SE_PUEDE_DESHACER', mensaje, datos);

@Injectable()
export class OperacionesService {
  constructor(
    private readonly motor: MotorAgendaService,
    private readonly repositorio: CitasRepository,
    private readonly ocupacion: OcupacionService,
    private readonly reglas: ReglasService,
    private readonly union: UnionCobro,
    private readonly inicio: InicioAutomaticoService,
    private readonly avisos: AvisosTutorService,
  ) {}

  /** Se llama después de guardar: anota en qué versión quedó cada cita. */
  async anotar(
    { manager, sesion, hoy }: Turno,
    tipo: Tipo,
    citas: Array<{ id: string; antes: CitaFila | null }>,
    series: SerieFila[] = [],
    cursos: CursoAntes[] = [],
  ): Promise<Operacion> {
    const { minutos_para_deshacer: minutos } = await this.reglas.vigente(manager, hoy);
    const versiones = await this.versiones(
      manager,
      citas.map(({ id }) => id),
    );
    const antes: Antes = {
      citas: citas.map((cita) => ({ ...cita, version: versiones.get(cita.id) as number })),
      series,
      ...(cursos.length && { cursos }),
    };
    const [operacion] = (await manager.query(
      `INSERT INTO servicios_educativos.cita_operacion (tipo, id_usuario, antes, deshacer_hasta)
       VALUES ($1, $2, $3, (${AHORA} AT TIME ZONE 'America/La_Paz') + make_interval(mins => NULLIF($4::int, 0)))
       RETURNING id_operacion::text AS id, to_char(deshacer_hasta AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deshacer_hasta`,
      [tipo, sesion.idPersona, JSON.stringify(antes), minutos],
    )) as Operacion[];
    return operacion.deshacer_hasta ? operacion : { id: null, deshacer_hasta: null };
  }

  /** Vuelve atrás una operación completa. Es otra operación: el historial conserva las dos. */
  deshacer(sesion: SesionAgenda, id: string, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'deshacer', solicitud, { id }, async (turno) => {
      const { manager } = turno;
      const { citas, series, cursos } = await this.exigirDeshacible(turno, id);
      const ids = citas.map((cita) => cita.id);

      const actuales = await this.repositorio.leer(manager, 'c.id_cita = ANY ($1::bigint[])', [ids]);
      const deId = new Map(actuales.map((cita) => [cita.id_cita, cita]));
      for (const { id: idCita, version, antes } of citas) {
        const actual = deId.get(idCita);
        if (actual?.version === version) continue;
        if (!actual || !(await this.inicio.soloLaInicioElReloj(turno, actual, version))) {
          throw no('No se puede deshacer: alguien cambió la clase después.');
        }
        // Volvería a una hora en la que ya nadie la inicia, y el tutor no podría cerrarla.
        if (antes?.estado === 'PROGRAMADA' && antes.fin <= turno.ahora) {
          throw no('No se puede deshacer: la clase ya empezó y su hora anterior ya pasó.');
        }
        deId.set(idCita, await this.inicio.anular(turno, actual));
      }

      // Deshacer una cancelación tardía quita su cargo: tampoco cambia un periodo cerrado.
      for (const { inicio } of actuales.filter((cita) => cita.cancelacion_fuera_de_plazo)) {
        await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [inicio.slice(0, 10)]);
      }

      const volver = citas.map(({ id: idCita, antes }): CitaFila => {
        const actual = deId.get(idCita) as CitaFila;
        if (!antes) return { ...actual, estado_registro: 'Inactivo' };
        const estaban = new Set(antes.alumnos.map((alumno) => alumno.id_estudiante));
        const agregados = actual.alumnos.filter((alumno) => !estaban.has(alumno.id_estudiante));
        return {
          ...antes,
          // Lo que anotó una versión anterior no la trae.
          nota: antes.nota === undefined ? actual.nota : antes.nota,
          alumnos: [...antes.alumnos, ...agregados.map((a) => ({ ...a, estado: 'RETIRADO' as const }))],
        };
      });
      const vivas = volver.filter(({ estado_registro }) => estado_registro === 'Activo');
      if (vivas.length) {
        const { choques } = await this.ocupacion.revisar(manager, sesion, vivas.map(planDe), {
          ahora: turno.ahora,
          permitePasado: true,
          ignorar: ids,
          cierre: '24:00',
        });
        if (choques.length) throw no('No se puede deshacer: ese horario ya se ocupó.', { choques });
      }

      // Antes de que la clase vuelva: lo que su cargo tomó del anticipo tiene que estar libre para reengancharse.
      await this.union.retirar(manager, ids, sesion.idPersona);
      try {
        await manager.query(`SELECT set_config('cpa.agenda_deshacer', 'si', true)`);
        await this.repositorio.guardar(manager, sesion.idPersona, volver);
        await this.repositorio.guardarAlumnos(manager, sesion.idPersona, vivas);
        await manager.query(`SELECT set_config('cpa.agenda_deshacer', '', true)`);
      } catch (error) {
        const conocido = toHttpDatabaseException(error);
        throw conocido ? no(`No se puede deshacer: ${conocido.message}`) : error;
      }
      const vueltos = await revivirSesiones(turno, this.ocupacion, id, cursos ?? []);
      for (const serie of series) await this.repositorio.guardarSerie(manager, serie);
      await this.avisarTutores(turno, [...deId.values()], volver);
      await this.avisarQueNoVan(turno, [...deId.values()], volver);
      await this.avisarQueVuelven(turno, [...deId.values()], volver, cursos ?? []);
      await manager.query(
        `WITH nueva AS (INSERT INTO servicios_educativos.cita_operacion (tipo, id_usuario, antes)
                        VALUES ('DESHACER', $2, $3) RETURNING id_operacion)
         UPDATE servicios_educativos.cita_operacion SET deshecha_por = nueva.id_operacion FROM nueva WHERE cita_operacion.id_operacion = $1`,
        [
          id,
          sesion.idPersona,
          JSON.stringify({
            citas: actuales.map((antes) => ({ id: antes.id_cita, antes })),
            series: [],
            ...(vueltos.length && { vueltos }),
          }),
        ],
      );
      const tocadas = [...actuales, ...volver].map(({ id_serie }) => id_serie);
      return this.motor.respuesta(turno, { id: null, deshacer_hasta: null }, ids, tocadas);
    });
  }

  /** Quien había recibido la clase la deja y vuelve a quien la tenía, también si se había reprogramado. */
  private avisarTutores(turno: Turno, actuales: CitaFila[], volver: CitaFila[]): Promise<void> {
    const vuelve = new Map(volver.filter((c) => c.estado_registro === 'Activo').map((cita) => [cita.id_cita, cita]));
    return this.avisos.avisar(
      turno,
      'CITA',
      actuales.flatMap((actual) => {
        const antes = vuelve.get(actual.id_cita) ?? vuelve.get(actual.id_cita_anterior ?? '');
        return antes ? [{ antes: ladoDe(actual), despues: ladoDe(antes) }] : [];
      }),
    );
  }

  /** Las que se habían creado y ya no están. Lo de una reprogramada lo dice la original, que vuelve. */
  private avisarQueNoVan(turno: Turno, actuales: CitaFila[], volver: CitaFila[]): Promise<void> {
    const quitadas = new Set(volver.filter((c) => c.estado_registro !== 'Activo').map(({ id_cita }) => id_cita));
    const seDaban = actuales.filter(
      ({ id_cita, id_cita_anterior, estado, estado_registro }) =>
        quitadas.has(id_cita) && !id_cita_anterior && estado_registro === 'Activo' && estado !== 'CANCELADA',
    );
    return this.avisos.avisarCancelacion(turno, { CITA: seDaban.map(ladoDe) });
  }

  /** Las que se habían cancelado y otra vez se dan. */
  private async avisarQueVuelven(turno: Turno, actuales: CitaFila[], volver: CitaFila[], cursos: CursoAntes[]) {
    const canceladas = new Set(actuales.filter(({ estado }) => estado === 'CANCELADA').map(({ id_cita }) => id_cita));
    const sesiones = [];
    for (const { id, sesiones: suyas } of cursos) {
      const ids = new Set(suyas.map((una) => una.id));
      sesiones.push(...(await leerSesiones(turno.manager, id, false)).filter((una) => ids.has(una.id)));
    }
    const citas = volver.filter(({ id_cita, estado }) => canceladas.has(id_cita) && estado !== 'CANCELADA');
    await this.avisos.avisarCancelacion(
      turno,
      { CITA: citas.map(ladoDe), SESION: sesiones.map(ladoDeSesion) },
      'VUELVEN',
    );
  }

  private async exigirDeshacible({ manager, sesion }: Turno, id: string): Promise<Antes> {
    const [operacion] = /^[1-9]\d{0,17}$/.test(id)
      ? ((await manager.query(
          `SELECT antes, deshecha_por, tipo = 'DESHACER' AS final,
                  COALESCE(deshacer_hasta < (${AHORA} AT TIME ZONE 'America/La_Paz'), true) AS vencida
             FROM servicios_educativos.cita_operacion WHERE id_operacion = $1 AND id_usuario = $2`,
          [id, sesion.idPersona],
        )) as Array<{ antes: Antes; deshecha_por: string | null; final: boolean; vencida: boolean }>)
      : [];
    if (!operacion) throw noEncontrado('No se encontró ese cambio entre los tuyos.');
    if (operacion.deshecha_por) throw no('Ese cambio ya se deshizo.');
    if (operacion.vencida || operacion.final) throw no('Ya no se puede deshacer ese cambio.');
    // Por la puerta del tutor no se toca una clase que hoy es de otra persona.
    const ajenas = (await manager.query(
      `SELECT 1 FROM servicios_educativos.cita WHERE id_cita = ANY ($1::bigint[]) AND id_tutor <> $2 LIMIT 1`,
      [operacion.antes.citas.map((cita) => cita.id), sesion.soloLoMio ? sesion.idTutor : null],
    )) as unknown[];
    if (ajenas.length) throw noEncontrado('No se encontró ese cambio entre los tuyos.');
    return operacion.antes;
  }

  private async versiones(manager: Turno['manager'], ids: string[]): Promise<Map<string, number>> {
    const filas = (await manager.query(
      `SELECT id_cita::text AS id, version_registro AS version FROM servicios_educativos.cita WHERE id_cita = ANY ($1::bigint[])`,
      [ids],
    )) as Array<{ id: string; version: number }>;
    return new Map(filas.map(({ id, version }) => [id, version]));
  }
}
