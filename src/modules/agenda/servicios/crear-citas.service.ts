import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { falta } from '../agenda.errores';
import { aMinutos, aMomento } from '../dominio/fechas';
import type { Plan, Reglas } from '../dominio/tipos';
import type { CambiosCitaAgendaDto, RevisarCitaAgendaDto } from '../dto/citas.dto';
import { Aviso, AvisosService } from './avisos.service';
import { alumnoNuevo, columnasDe, conSuDia, permitePasado, planDe, SIN_NOVEDAD } from './cita-plan';
import { CitaNueva, CitasRepository } from './citas.repository';
import { AHORA } from './citas.lectura';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import { OcupacionService } from './ocupacion.service';
import { OperacionesService } from './operaciones.service';
import { PedidoService } from './pedido.service';
import { PreciosService } from './precios.service';
import { ReglasService } from './reglas.service';
import type { SesionAgenda } from './sesion-agenda.service';

@Injectable()
export class CrearCitasService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly repositorio: CitasRepository,
    private readonly ocupacion: OcupacionService,
    private readonly pedidos: PedidoService,
    private readonly precios: PreciosService,
    private readonly avisos: AvisosService,
    private readonly reglas: ReglasService,
    private readonly operaciones: OperacionesService,
  ) {}

  crear(sesion: SesionAgenda, cuerpo: CambiosCitaAgendaDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'crear', solicitud, { ...cuerpo }, async (turno) => {
      const { manager, hoy, ahora } = turno;
      const base = this.pedidos.completo(cuerpo, sesion.soloLoMio ? sesion.idTutor : (cuerpo.id_tutor ?? null));
      const motivo = this.pedidos.motivo(cuerpo.motivo);
      const planes = await this.planes(manager, base, cuerpo.repeticion, hoy);
      const reglas = await this.reglas.porFecha(manager, [...planes.map(({ fecha }) => fecha), hoy]);
      new Set(planes.map(({ fecha }) => reglas.get(fecha) as Reglas)).forEach((r) => this.pedidos.horario(base, r));
      const pagos = await this.pedidos.referencias(manager, sesion, {
        tutores: [base.idTutor],
        aula: base.idAula,
        materia: base.idMateria,
        alumnos: base.alumnos,
      });
      await this.ocupacion.exigirLibre(manager, sesion, planes, {
        ahora,
        permitePasado: permitePasado(sesion, planes.length),
        ignorar: [],
        cierre: (reglas.get(base.fecha) as Reglas).hora_cierre,
      });
      const atraso = await this.atraso(turno, base, cuerpo.motivo_atraso);
      const precio = await this.precios.calcular(manager, planes, reglas);

      const { repeticion } = cuerpo;
      const id_serie =
        repeticion && planes.length > 1
          ? await this.repositorio.crearSerie(
              manager,
              sesion.idPersona,
              conSuDia(repeticion.dias, base),
              repeticion.hasta,
            )
          : null;
      const nuevas = planes.map(
        (plan): CitaNueva => ({
          ...SIN_NOVEDAD,
          ...atraso,
          ...columnasDe(plan),
          id_serie,
          motivo,
          tarifa_tutor_hora: pagos.get(base.idTutor) as string,
          alumnos: plan.alumnos.map((id) => alumnoNuevo(id, this.precios.exigir(precio(plan, id), plan))),
        }),
      );
      const ids = await this.repositorio.crear(manager, sesion.idPersona, nuevas);
      const operacion = await this.operaciones.anotar(
        turno,
        'CREAR',
        ids.map((id) => ({ id, antes: null })),
      );
      return this.motor.respuesta(turno, operacion, ids, [id_serie]);
    });
  }

  /** No escribe ni toma el turno: es una vista previa mientras la persona elige. */
  async revisar(sesion: SesionAgenda, cuerpo: RevisarCitaAgendaDto) {
    const db = this.dataSource;
    const [{ ahora }] = (await db.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const hoy = ahora.slice(0, 10);
    const actual = cuerpo.id_cita ? await this.repositorio.una(db, sesion, cuerpo.id_cita) : undefined;
    const previo = actual && planDe(actual);
    const plan = {
      idTutor: (sesion.soloLoMio ? sesion.idTutor : cuerpo.id_tutor) ?? previo?.idTutor ?? '0',
      idAula: cuerpo.id_aula ?? previo?.idAula ?? '0',
      idMateria: cuerpo.id_materia ?? previo?.idMateria ?? '0',
      alumnos: cuerpo.alumnos ?? previo?.alumnos ?? [],
      fecha: cuerpo.fecha ?? previo?.fecha,
      inicio: cuerpo.hora_inicio ? aMinutos(cuerpo.hora_inicio) : previo?.inicio,
      fin: cuerpo.hora_fin ? aMinutos(cuerpo.hora_fin) : previo?.fin,
    };
    if (plan.fecha === undefined || plan.inicio === undefined || plan.fin === undefined) {
      throw falta(plan.fecha === undefined ? 'fecha' : 'hora_inicio', 'Indica la fecha y las horas.');
    }
    if (sesion.soloLoMio) {
      // Antes de mirar nada: el choque diría el nombre y las horas de un alumno que no es suyo.
      const alumnos = plan.alumnos.filter((id) => !previo?.alumnos.includes(id));
      await this.pedidos.referencias(db, sesion, { alumnos });
    }
    const planes = await this.planes(db, plan as Plan, cuerpo.repeticion, hoy);
    const reglas = await this.reglas.porFecha(
      db,
      planes.map(({ fecha }) => fecha),
    );
    const reglasDelDia = reglas.get(planes[0].fecha) as Reglas;
    this.pedidos.horario(planes[0], reglasDelDia);
    const revision = await this.ocupacion.revisar(db, sesion, planes, {
      ahora,
      permitePasado: permitePasado(sesion, planes.length),
      ignorar: actual ? [actual.id_cita] : [],
      cierre: reglasDelDia.hora_cierre,
    });
    const avisos = await this.avisos.de(db, planes, ahora);
    const precio = (await this.precios.calcular(db, planes, reglas))(planes[0], planes[0].alumnos[0] ?? null);
    const sinTarifa: Aviso = {
      fecha: planes[0].fecha,
      tipo: 'SIN_TARIFA',
      mensaje: 'Todavía no hay una tarifa registrada para esta clase: no se podrá guardar',
    };
    return {
      total_clases: planes.length,
      precio_alumno: precio?.precio ?? null,
      choques: revision.choques,
      // Una hora pasada ya es choque: avisar además que es atrasada confunde.
      avisos: [
        ...(precio ? [] : [sinTarifa]),
        ...avisos.filter(
          ({ tipo, fecha }) =>
            tipo !== 'ATRASADA' || !revision.choques.some((x) => x.tipo === 'PASADO' && x.fecha === fecha),
        ),
      ],
      alternativas: revision.alternativas,
    };
  }

  /** Marca de clase atrasada, con su motivo. Nulo si la hora no pasó. */
  async atraso(
    { manager, sesion, ahora }: Turno,
    plan: Plan,
    motivo: string | null | undefined,
    yaMarcada: string | null = null,
  ) {
    if (aMomento(plan.fecha, plan.inicio) >= ahora) return null;
    if (!motivo && !yaMarcada) throw falta('motivo_atraso', 'Escribe por qué se registra tarde.');
    await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [plan.fecha]);
    // La marca no se borra ni se reescribe: vale la primera.
    if (yaMarcada) return null;
    const [{ registrado }] = (await manager.query(
      `SELECT (${AHORA} AT TIME ZONE 'America/La_Paz')::text AS registrado`,
    )) as Array<{ registrado: string }>;
    return { atraso_motivo: motivo, atraso_por: sesion.idPersona, atraso_registrado: registrado };
  }

  private async planes(
    db: Parameters<ReglasService['vigente']>[0],
    base: Plan,
    repeticion: CambiosCitaAgendaDto['repeticion'],
    hoy: string,
  ): Promise<Plan[]> {
    this.pedidos.fechaReal(base.fecha, 'fecha', hoy);
    const reglas = await this.reglas.vigente(db, base.fecha);
    return this.pedidos.fechas(base.fecha, repeticion, reglas, hoy).map((fecha) => ({ ...base, fecha }));
  }
}
