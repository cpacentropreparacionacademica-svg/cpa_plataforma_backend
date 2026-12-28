import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { parametro, regla } from '../agenda.errores';
import { aCentavos } from '../dominio/dinero';
import { DIAS, siguenJuntos } from '../../registros/dominio/sesiones';
import { correrDias, diasEntre, sumarDias } from '../dominio/fechas';
import type { AlcanceSerie, Plan, Reglas } from '../dominio/tipos';
import type { CambiarCitaAgendaDto, CambiosCitaAgendaDto } from '../dto/citas.dto';
import { AcuerdosService } from './acuerdos.service';
import { AvisosTutorService } from './avisos-tutor.service';
import {
  alumnoNuevo,
  cambiaPago,
  cambiaPrecio,
  columnasDe,
  empiezaAntes,
  lugaresPorComprobar,
  ladoDe,
  Paso,
  pasosDe,
  permitePasado,
  rebajaDe,
  seMueve,
  serieNueva,
  SIN_NOVEDAD,
} from './cita-plan';
import { AlumnoFila, CitaFila, CitaNueva, CitasRepository, SerieFila, SerieNueva } from './citas.repository';
import { CrearCitasService } from './crear-citas.service';
import { InicioAutomaticoService } from './inicio-automatico.service';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import { OcupacionService } from './ocupacion.service';
import { OperacionesService } from './operaciones.service';
import { PedidoService } from './pedido.service';
import { PreciosService } from './precios.service';
import { ReglasService } from './reglas.service';
import type { Db, SesionAgenda } from './sesion-agenda.service';

const turnoDe = (dia: number) => ({ dia: DIAS[dia - 1], desde: '', hasta: '' });

/** Mover, estirar y editar una cita, las siguientes o todas las que faltan. Todo o nada. */
@Injectable()
export class CambiarCitasService {
  constructor(
    private readonly motor: MotorAgendaService,
    private readonly repositorio: CitasRepository,
    private readonly ocupacion: OcupacionService,
    private readonly pedidos: PedidoService,
    private readonly precios: PreciosService,
    private readonly reglas: ReglasService,
    private readonly operaciones: OperacionesService,
    private readonly altas: CrearCitasService,
    private readonly inicio: InicioAutomaticoService,
    private readonly acuerdos: AcuerdosService,
    private readonly avisos: AvisosTutorService,
  ) {}

  cambiar(sesion: SesionAgenda, id: string, cuerpo: CambiarCitaAgendaDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'cambiar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager } = turno;
      const { cambios } = cuerpo;
      const mensaje = 'Solo se cambia una clase programada.';
      const tocada = await this.inicio.tomar(turno, id, cuerpo.version, mensaje);
      const alcance = tocada.id_serie ? (cuerpo.alcance ?? 'ESTA') : 'ESTA';
      const alcanzadas = await this.alcanzadas(turno, tocada, alcance);
      const fecha = cambios.fecha && this.pedidos.fechaReal(cambios.fecha, 'fecha', turno.hoy);
      const todos = pasosDe(tocada, alcanzadas, cambios, fecha);
      this.inicio.exigirPorDelante(turno, tocada, cuerpo.version, todos[0].plan);
      const pasos = this.cambian(tocada, todos, cuerpo);
      const citas = pasos.map(({ antes }) => antes);
      const nuevas = await this.repetidas(turno, tocada, todos[0], cambios);
      const motivo = cambios.motivo === undefined ? undefined : this.pedidos.motivo(cambios.motivo);

      const fechas = [...pasos.map(({ plan }) => plan.fecha), ...nuevas.map(({ fecha }) => fecha)];
      const reglas = await this.reglas.porFecha(manager, fechas);
      for (const paso of pasos.filter(seMueve)) {
        this.pedidos.horario(paso.plan, reglas.get(paso.plan.fecha) as Reglas);
      }
      await this.referencias(turno, pasos, cambios);
      await this.exigirLibre(turno, pasos, nuevas, reglas);
      const atraso =
        pasos.length === 1 && empiezaAntes(pasos[0])
          ? await this.altas.atraso(turno, pasos[0].plan, cambios.motivo_atraso, pasos[0].antes.atraso_registrado)
          : null;

      const { series, idSerie } = await this.serieDe(
        turno,
        tocada,
        alcance,
        citas,
        todos[0],
        nuevas.length && cambios.repeticion
          ? serieNueva(cambios.repeticion, [todos[0].plan.fecha, ...nuevas.map((nueva) => nueva.fecha)])
          : null,
      );
      const alumnos = await this.alumnos(turno, pasos, nuevas, reglas, cambios.acuerdos);
      const pago = await this.precios.pagos(manager, [...pasos.map(({ plan }) => plan), ...nuevas]);
      const despues = pasos.map(
        ({ antes, previo, plan }, i): CitaFila => ({
          ...antes,
          ...columnasDe(plan),
          ...atraso,
          motivo: motivo ?? antes.motivo,
          nota: cambios.nota === undefined ? antes.nota : cambios.nota,
          id_serie: idSerie,
          tarifa_tutor_hora: cambiaPago({ previo, plan }) ? pago(plan) : antes.tarifa_tutor_hora,
          alumnos: alumnos[i],
        }),
      );
      await this.repositorio.guardarAlumnos(manager, sesion.idPersona, despues);
      await this.repositorio.guardar(manager, sesion.idPersona, despues);
      const altas = nuevas.map(
        (plan, i): CitaNueva => ({
          ...SIN_NOVEDAD,
          ...columnasDe(plan),
          id_serie: idSerie,
          motivo: motivo ?? tocada.motivo,
          nota: cambios.nota === undefined ? tocada.nota : cambios.nota,
          tarifa_tutor_hora: pago(plan),
          alumnos: alumnos[pasos.length + i],
        }),
      );
      const creadas = altas.length ? await this.repositorio.crear(manager, sesion.idPersona, altas) : [];
      await this.avisos.avisar(
        turno,
        'CITA',
        citas.map((antes, i) => ({ antes: ladoDe(antes), despues: ladoDe(despues[i]) })),
      );
      await this.avisos.avisarNuevas(
        turno,
        'CITA',
        altas.map(({ id_tutor: tutor, inicio, fin }, i) => ({ id: creadas[i], tutor, inicio, fin })),
      );
      const operacion = await this.operaciones.anotar(
        turno,
        'CAMBIAR',
        [
          ...citas.map((antes) => ({ id: antes.id_cita, antes })),
          ...creadas.map((nueva) => ({ id: nueva, antes: null })),
        ],
        series,
      );
      const ids = [...citas.map(({ id_cita }) => id_cita), ...creadas];
      return this.motor.respuesta(turno, operacion, ids, [tocada.id_serie, idSerie]);
    });
  }

  /** La tocada primero. De su serie, solo lo que falta por dictar. */
  async alcanzadas(
    { manager, ahora, sesion }: { manager: Db } & Pick<Turno, 'ahora' | 'sesion'>,
    tocada: CitaFila,
    alcance: AlcanceSerie = 'ESTA',
  ): Promise<CitaFila[]> {
    if (alcance === 'ESTA' || !tocada.id_serie) return [tocada];
    const otras = await this.repositorio.leer(
      manager,
      `c.id_serie = $1 AND c.id_cita <> $2 AND c.estado = 'PROGRAMADA' AND c.estado_registro = 'Activo'
         AND c.inicio > $3 AND ($4::timestamp IS NULL OR c.inicio >= $4) AND ($5::bigint IS NULL OR c.id_tutor = $5)`,
      [
        tocada.id_serie,
        tocada.id_cita,
        ahora,
        alcance === 'SIGUIENTES' ? tocada.inicio : null,
        // Coordinación pudo dar alguna clase de la serie a otro tutor: esa no es suya.
        sesion.soloLoMio ? sesion.idTutor : null,
      ],
    );
    return [tocada, ...otras];
  }

  /** Las que cambian de verdad: sin las que se saltan, que quedan como estaban. */
  cambian(tocada: CitaFila, pasos: Paso[], { saltar, version }: { saltar?: string[]; version: number }): Paso[] {
    const quedan = new Set(saltar ?? []);
    const cambian = pasos.filter(({ plan }) => !quedan.has(plan.fecha));
    if (!cambian.length) throw regla('REGLA_NO_CUMPLIDA', 'saltar', 'No queda ninguna clase por cambiar.');
    // Ya se le quitó el inicio que hizo el reloj: tiene que cambiar.
    if (tocada.version !== version && quedan.has(pasos[0].plan.fecha)) {
      throw regla('REGLA_NO_CUMPLIDA', 'saltar', 'Esa clase ya había empezado: cámbiala a ella sola.');
    }
    const vacia = cambian.find(({ plan }) => !plan.alumnos.length);
    if (!vacia) return cambian;
    const mensaje = `La clase del ${vacia.plan.fecha.split('-').reverse().join('/')} se quedaría sin alumnos: sáltala o cancélala.`;
    throw regla('REGLA_NO_CUMPLIDA', 'saltar', mensaje);
  }

  /** Convertir una cita suelta en serie: las clases que se suman a ella. */
  private async repetidas({ manager, hoy }: Turno, tocada: CitaFila, { plan }: Paso, cambios: CambiosCitaAgendaDto) {
    if (!cambios.repeticion) return [];
    if (tocada.id_serie) throw parametro('repeticion', 'Esta clase ya se repite. Cambia sus días moviéndola.');
    const reglas = await this.reglas.vigente(manager, plan.fecha);
    const [, ...resto] = this.pedidos.fechas(plan.fecha, cambios.repeticion, reglas, hoy);
    return resto.map((fecha): Plan => ({ ...plan, fecha }));
  }

  private referencias({ manager, sesion }: Turno, pasos: Paso[], cambios: CambiosCitaAgendaDto) {
    const estaban = new Set(pasos.flatMap(({ previo }) => previo.alumnos));
    const cambiaTutor =
      cambios.id_tutor !== undefined && pasos.some(({ previo }) => previo.idTutor !== cambios.id_tutor);
    return this.pedidos.referencias(manager, sesion, {
      tutores: cambiaTutor ? [cambios.id_tutor as string] : [],
      aula: cambios.id_aula,
      // La que ya tiene se conserva aunque hoy esté de baja.
      materia: pasos.some(({ previo }) => previo.idMateria !== cambios.id_materia) ? cambios.id_materia : undefined,
      alumnos: (cambios.alumnos ?? []).filter((id) => !estaban.has(id)),
    });
  }

  private async exigirLibre(turno: Turno, pasos: Paso[], nuevas: Plan[], reglas: Map<string, Reglas>): Promise<void> {
    const { manager, sesion, ahora } = turno;
    const permitido = permitePasado(sesion, pasos.length + nuevas.length);
    const contexto = {
      ahora,
      ignorar: pasos.map(({ antes }) => antes.id_cita),
      cierre: (reglas.get(pasos[0].plan.fecha) as Reglas).hora_cierre,
    };
    for (const { planes, permitePasado } of lugaresPorComprobar(pasos, nuevas, ahora, permitido)) {
      await this.ocupacion.exigirLibre(manager, sesion, planes, { ...contexto, permitePasado });
    }
  }

  private async alumnos(
    turno: Turno,
    pasos: Paso[],
    nuevas: Plan[],
    reglas: Map<string, Reglas>,
    acuerdos: CambiosCitaAgendaDto['acuerdos'],
  ): Promise<AlumnoFila[][]> {
    const { manager } = turno;
    const misma = await this.precios.mismaMateria(manager, pasos);
    const precio = await this.precios.calcular(manager, [...pasos.map(({ plan }) => plan), ...nuevas], reglas);
    const nuevo = (plan: Plan, id: string) => alumnoNuevo(id, this.precios.exigir(precio(plan, id), plan));
    const deCambio = (paso: Paso): AlumnoFila[] => {
      const { antes, plan } = paso;
      const recalcula = cambiaPrecio(paso, misma);
      const quedan = plan.alumnos.map((id): AlumnoFila => {
        const actual = antes.alumnos.find((alumno) => alumno.id_estudiante === id && alumno.estado !== 'RETIRADO');
        if (!actual) return nuevo(plan, id);
        if (!recalcula) return actual;
        return { ...nuevo(plan, id), ...rebajaDe(actual) };
      });
      const salen = antes.alumnos.filter(({ id_estudiante }) => !plan.alumnos.includes(id_estudiante));
      return [...quedan, ...salen.map((alumno) => ({ ...alumno, estado: 'RETIRADO' as const }))];
    };
    const quedan = [...pasos.map(deCambio), ...nuevas.map((plan) => plan.alumnos.map((id) => nuevo(plan, id)))];
    const acordados = await this.acuerdos.aplicar(turno, quedan, acuerdos);
    const excede = ({ estado, descuento_monto, precio }: AlumnoFila) =>
      estado !== 'RETIRADO' && aCentavos(descuento_monto) > aCentavos(precio);
    if (!acordados.some((clase) => clase.some(excede))) return acordados;
    throw regla(
      'DESCUENTO_MAYOR_AL_PRECIO',
      'hora_fin',
      'El descuento autorizado sería mayor que el nuevo precio. Quita o baja el descuento antes de cambiar la clase.',
    );
  }

  /**
   * En qué serie quedan las citas cambiadas, y cómo estaban las series que se tocaron.
   * «Esta y las siguientes» cierra la serie en la última que queda y abre otra.
   */
  private async serieDe(
    { manager, sesion }: Turno,
    tocada: CitaFila,
    alcance: AlcanceSerie,
    citas: CitaFila[],
    { previo, plan }: Paso,
    nueva: SerieNueva | null,
  ): Promise<{ series: SerieFila[]; idSerie: string | null }> {
    if (nueva) return { series: [], idSerie: await this.repositorio.crearSerie(manager, sesion.idPersona, nueva) };
    if (!tocada.id_serie || alcance === 'ESTA') return { series: [], idSerie: tocada.id_serie };

    const serie = await this.repositorio.leerSerie(manager, tocada.id_serie);
    const corre = diasEntre(previo.fecha, plan.fecha);
    if (corre && serie.cada_semanas > 1 && !siguenJuntos(serie.dias.map(turnoDe), corre)) {
      const mensaje = `Esta clase va cada ${serie.cada_semanas} semanas en varios días, y al correrlos quedarían en semanas distintas. Muévela dentro de la misma semana.`;
      throw regla('REGLA_NO_CUMPLIDA', 'fecha', mensaje);
    }
    const movida = { dias: correrDias(serie.dias, corre), hasta: sumarDias(serie.hasta, corre) };
    const [{ ultima }] = (await manager.query(
      `SELECT MAX(inicio)::date::text AS ultima FROM servicios_educativos.cita
        WHERE id_serie = $1 AND estado_registro = 'Activo' AND id_cita <> ALL ($2::bigint[])`,
      [serie.id_serie, citas.map(({ id_cita }) => id_cita)],
    )) as Array<{ ultima: string | null }>;
    if (alcance === 'TODAS' || !ultima) {
      if (corre) await this.repositorio.guardarSerie(manager, { ...serie, ...movida });
      return { series: [serie], idSerie: serie.id_serie };
    }
    await this.repositorio.guardarSerie(manager, { ...serie, hasta: ultima, termina_tras: null });
    // Lo que se eligió por número de clases sigue contándose: ahora son las que pasan a la nueva.
    const suya = { ...serie, ...movida, termina_tras: serie.termina_tras && citas.length };
    const idSerie = await this.repositorio.crearSerie(manager, sesion.idPersona, suya, serie.id_serie);
    return { series: [serie], idSerie };
  }
}
