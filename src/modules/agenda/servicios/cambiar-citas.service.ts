import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { parametro, regla } from '../agenda.errores';
import { aCentavos } from '../dominio/dinero';
import { aMinutos, aMomento, correrDias, diasEntre, sumarDias } from '../dominio/fechas';
import type { AlcanceSerie, Plan, Reglas } from '../dominio/tipos';
import type { CambiarCitaAgendaDto, CambiosCitaAgendaDto } from '../dto/citas.dto';
import { alumnoNuevo, columnasDe, conSuDia, permitePasado, planDe, SIN_NOVEDAD } from './cita-plan';
import { AlumnoFila, CitaFila, CitaNueva, CitasRepository, SerieFila } from './citas.repository';
import { CrearCitasService } from './crear-citas.service';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import { OcupacionService } from './ocupacion.service';
import { OperacionesService } from './operaciones.service';
import { PedidoService } from './pedido.service';
import { PreciosService } from './precios.service';
import { ReglasService } from './reglas.service';
import type { SesionAgenda } from './sesion-agenda.service';

interface Cambio {
  antes: CitaFila;
  previo: Plan;
  plan: Plan;
}

const mismo = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
const seMueve = ({ previo, plan }: Cambio) =>
  previo.fecha !== plan.fecha || previo.inicio !== plan.inicio || previo.fin !== plan.fin;
const cambiaRecurso = ({ previo, plan }: Cambio) => previo.idTutor !== plan.idTutor || previo.idAula !== plan.idAula;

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
  ) {}

  cambiar(sesion: SesionAgenda, id: string, cuerpo: CambiarCitaAgendaDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'cambiar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager } = turno;
      const { cambios } = cuerpo;
      const mensaje = 'Solo se cambia una clase programada.';
      const tocada = await this.motor.tomar(turno, id, cuerpo.version, ['PROGRAMADA'], mensaje);
      const alcance = tocada.id_serie ? (cuerpo.alcance ?? 'ESTA') : 'ESTA';
      const citas = await this.alcanzadas(turno, tocada, alcance);
      const pasos = this.pasos(turno, tocada, citas, cambios);
      const nuevas = await this.repetidas(turno, tocada, pasos[0], cambios);
      const motivo = cambios.motivo === undefined ? undefined : this.pedidos.motivo(cambios.motivo);

      const fechas = [...pasos.map(({ plan }) => plan.fecha), ...nuevas.map(({ fecha }) => fecha)];
      const reglas = await this.reglas.porFecha(manager, fechas);
      for (const paso of pasos.filter(seMueve)) {
        this.pedidos.horario(paso.plan, reglas.get(paso.plan.fecha) as Reglas);
      }
      const pagos = await this.referencias(turno, pasos, cambios);
      await this.exigirLibre(turno, pasos, nuevas, reglas);
      const atraso =
        pasos.length === 1 && this.empiezaAntes(pasos[0])
          ? await this.altas.atraso(turno, pasos[0].plan, cambios.motivo_atraso, tocada.atraso_registrado)
          : null;

      const { series, idSerie } = await this.serieDe(
        turno,
        tocada,
        alcance,
        citas,
        pasos[0],
        nuevas.length ? cambios.repeticion : null,
      );
      const alumnos = await this.alumnos(turno, pasos, nuevas, reglas);
      const despues = pasos.map(
        ({ antes, plan }, i): CitaFila => ({
          ...antes,
          ...columnasDe(plan),
          ...atraso,
          motivo: motivo ?? antes.motivo,
          id_serie: idSerie,
          tarifa_tutor_hora: pagos.get(plan.idTutor) ?? antes.tarifa_tutor_hora,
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
          tarifa_tutor_hora: despues[0].tarifa_tutor_hora,
          alumnos: alumnos[pasos.length + i],
        }),
      );
      const creadas = altas.length ? await this.repositorio.crear(manager, sesion.idPersona, altas) : [];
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
    { manager, ahora, sesion }: Turno,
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

  private pasos({ hoy }: Turno, tocada: CitaFila, citas: CitaFila[], cambios: CambiosCitaAgendaDto): Cambio[] {
    const fecha = cambios.fecha && this.pedidos.fechaReal(cambios.fecha, 'fecha', hoy);
    const corre = fecha ? diasEntre(tocada.inicio.slice(0, 10), fecha) : 0;
    // La hora se corre lo mismo en todas: una que ya se había movido conserva su diferencia.
    const { inicio, fin } = planDe(tocada);
    const correInicio = cambios.hora_inicio ? aMinutos(cambios.hora_inicio) - inicio : 0;
    const correFin = cambios.hora_fin ? aMinutos(cambios.hora_fin) - fin : 0;
    return citas.map((antes) => {
      const previo = planDe(antes);
      return {
        antes,
        previo,
        plan: {
          fecha: sumarDias(previo.fecha, corre),
          inicio: previo.inicio + correInicio,
          fin: previo.fin + correFin,
          idTutor: cambios.id_tutor ?? previo.idTutor,
          idAula: cambios.id_aula ?? previo.idAula,
          idMateria: cambios.id_materia ?? previo.idMateria,
          alumnos: cambios.alumnos ?? previo.alumnos,
        },
      };
    });
  }

  /** Convertir una cita suelta en serie: las clases que se suman a ella. */
  private async repetidas({ manager, hoy }: Turno, tocada: CitaFila, { plan }: Cambio, cambios: CambiosCitaAgendaDto) {
    if (!cambios.repeticion) return [];
    if (tocada.id_serie) throw parametro('repeticion', 'Esta clase ya se repite. Cambia sus días moviéndola.');
    const reglas = await this.reglas.vigente(manager, plan.fecha);
    const [, ...resto] = this.pedidos.fechas(plan.fecha, cambios.repeticion, reglas, hoy);
    return resto.map((fecha): Plan => ({ ...plan, fecha }));
  }

  private referencias({ manager, sesion }: Turno, pasos: Cambio[], cambios: CambiosCitaAgendaDto) {
    const estaban = new Set(pasos.flatMap(({ previo }) => previo.alumnos));
    const cambiaTutor =
      cambios.id_tutor !== undefined && pasos.some(({ previo }) => previo.idTutor !== cambios.id_tutor);
    return this.pedidos.referencias(manager, sesion, {
      tutores: cambiaTutor ? [cambios.id_tutor as string] : [],
      aula: cambios.id_aula,
      materia: cambios.id_materia,
      alumnos: (cambios.alumnos ?? []).filter((id) => !estaban.has(id)),
    });
  }

  private empiezaAntes({ previo, plan }: Cambio): boolean {
    return previo.fecha !== plan.fecha || previo.inicio !== plan.inicio;
  }

  /**
   * Lo que no se mueve no se vuelve a comprobar: un bloqueo puesto después sobre la clase no
   * debe impedir corregir su materia.
   */
  private async exigirLibre(turno: Turno, pasos: Cambio[], nuevas: Plan[], reglas: Map<string, Reglas>): Promise<void> {
    const { manager, sesion, ahora } = turno;
    const total = pasos.length + nuevas.length;
    const contexto = {
      ahora,
      permitePasado: permitePasado(sesion, total),
      ignorar: pasos.map(({ antes }) => antes.id_cita),
      cierre: (reglas.get(pasos[0].plan.fecha) as Reglas).hora_cierre,
    };
    const movidas = pasos.filter((paso) => seMueve(paso) || cambiaRecurso(paso));
    // Con la clase en su hora y sin terminar, cambiar de aula o de tutor todavía sirve.
    const enSuHora = movidas.every(
      (paso) => !this.empiezaAntes(paso) && aMomento(paso.plan.fecha, paso.plan.fin) > ahora,
    );
    await this.ocupacion.exigirLibre(manager, sesion, [...movidas.map(({ plan }) => plan), ...nuevas], {
      ...contexto,
      permitePasado: contexto.permitePasado || (enSuHora && !nuevas.length),
    });
    const conAlumnos = pasos
      .filter((paso) => !movidas.includes(paso) && !mismo(paso.previo.alumnos, paso.plan.alumnos))
      .map(({ plan, previo }) => ({
        ...plan,
        // Sin tutor ni aula: solo se comprueba a quien se agrega.
        idTutor: '0',
        idAula: '0',
        alumnos: plan.alumnos.filter((id) => !previo.alumnos.includes(id)),
      }));
    await this.ocupacion.exigirLibre(manager, sesion, conAlumnos, { ...contexto, permitePasado: true });
  }

  /** Precio nuevo si cambia fecha, duración, materia o tutor. Si no, cada quien conserva el suyo. */
  private async alumnos({ manager }: Turno, pasos: Cambio[], nuevas: Plan[], reglas: Map<string, Reglas>) {
    const precio = await this.precios.calcular(manager, [...pasos.map(({ plan }) => plan), ...nuevas], reglas);
    const nuevo = (plan: Plan, id: string) => alumnoNuevo(id, this.precios.exigir(precio(plan, id), plan));
    const deCambio = ({ antes, previo, plan }: Cambio): AlumnoFila[] => {
      const recalcula =
        previo.fecha !== plan.fecha ||
        previo.fin - previo.inicio !== plan.fin - plan.inicio ||
        previo.idMateria !== plan.idMateria ||
        previo.idTutor !== plan.idTutor;
      const quedan = plan.alumnos.map((id): AlumnoFila => {
        const actual = antes.alumnos.find((alumno) => alumno.id_estudiante === id && alumno.estado !== 'RETIRADO');
        if (!actual) return nuevo(plan, id);
        if (!recalcula) return actual;
        const { descuento_monto, descuento_motivo, descuento_por } = actual;
        const alumno = { ...nuevo(plan, id), descuento_monto, descuento_motivo, descuento_por };
        if (aCentavos(descuento_monto) > aCentavos(alumno.precio)) {
          throw regla(
            'DESCUENTO_MAYOR_AL_PRECIO',
            'hora_fin',
            'El descuento autorizado sería mayor que el nuevo precio. Quita o baja el descuento antes de cambiar la clase.',
          );
        }
        return alumno;
      });
      const salen = antes.alumnos.filter(({ id_estudiante }) => !plan.alumnos.includes(id_estudiante));
      return [...quedan, ...salen.map((alumno) => ({ ...alumno, estado: 'RETIRADO' as const }))];
    };
    return [...pasos.map(deCambio), ...nuevas.map((plan) => plan.alumnos.map((id) => nuevo(plan, id)))];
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
    { previo, plan }: Cambio,
    repeticion: CambiosCitaAgendaDto['repeticion'],
  ): Promise<{ series: SerieFila[]; idSerie: string | null }> {
    if (repeticion) {
      const dias = conSuDia(repeticion.dias, plan);
      const idSerie = await this.repositorio.crearSerie(manager, sesion.idPersona, dias, repeticion.hasta);
      return { series: [], idSerie };
    }
    if (!tocada.id_serie || alcance === 'ESTA') return { series: [], idSerie: tocada.id_serie };

    const serie = await this.repositorio.leerSerie(manager, tocada.id_serie);
    const corre = diasEntre(previo.fecha, plan.fecha);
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
    await this.repositorio.guardarSerie(manager, { ...serie, hasta: ultima });
    const { dias, hasta } = movida;
    const idSerie = await this.repositorio.crearSerie(manager, sesion.idPersona, dias, hasta, serie.id_serie);
    return { series: [serie], idSerie };
  }
}
