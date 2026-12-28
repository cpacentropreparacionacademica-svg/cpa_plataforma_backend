import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { falta } from '../agenda.errores';
import { aMomento } from '../dominio/fechas';
import type { Plan, Reglas } from '../dominio/tipos';
import type { CambiosCitaAgendaDto } from '../dto/citas.dto';
import { AcuerdosService } from './acuerdos.service';
import { AvisosTutorService } from './avisos-tutor.service';
import { alumnoNuevo, columnasDe, permitePasado, serieNueva, SIN_NOVEDAD } from './cita-plan';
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
    private readonly motor: MotorAgendaService,
    private readonly repositorio: CitasRepository,
    private readonly ocupacion: OcupacionService,
    private readonly pedidos: PedidoService,
    private readonly precios: PreciosService,
    private readonly reglas: ReglasService,
    private readonly operaciones: OperacionesService,
    private readonly acuerdos: AcuerdosService,
    private readonly avisos: AvisosTutorService,
  ) {}

  crear(sesion: SesionAgenda, cuerpo: CambiosCitaAgendaDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'crear', solicitud, { ...cuerpo }, async (turno) => {
      const { manager, hoy, ahora } = turno;
      const base = this.pedidos.completo(cuerpo, sesion.soloLoMio ? sesion.idTutor : (cuerpo.id_tutor ?? null));
      const motivo = this.pedidos.motivo(cuerpo.motivo);
      const planes = await this.planes(manager, base, cuerpo.repeticion, hoy);
      const reglas = await this.reglas.porFecha(manager, [...planes.map(({ fecha }) => fecha), hoy]);
      new Set(planes.map(({ fecha }) => reglas.get(fecha) as Reglas)).forEach((r) => this.pedidos.horario(base, r));
      await this.pedidos.referencias(manager, sesion, {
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
      const serie =
        repeticion && planes.length > 1
          ? serieNueva(
              repeticion,
              planes.map(({ fecha }) => fecha),
            )
          : null;
      const id_serie = serie && (await this.repositorio.crearSerie(manager, sesion.idPersona, serie));
      const alumnos = await this.acuerdos.aplicar(
        turno,
        planes.map((plan) => plan.alumnos.map((id) => alumnoNuevo(id, this.precios.exigir(precio(plan, id), plan)))),
        cuerpo.acuerdos,
      );
      const pago = await this.precios.pagos(manager, planes);
      const nuevas = planes.map(
        (plan, i): CitaNueva => ({
          ...SIN_NOVEDAD,
          ...atraso,
          ...columnasDe(plan),
          id_serie,
          motivo,
          nota: cuerpo.nota ?? null,
          tarifa_tutor_hora: pago(plan),
          alumnos: alumnos[i],
        }),
      );
      const ids = await this.repositorio.crear(manager, sesion.idPersona, nuevas);
      await this.avisos.avisarNuevas(
        turno,
        'CITA',
        nuevas.map(({ id_tutor: tutor, inicio, fin }, i) => ({ id: ids[i], tutor, inicio, fin })),
      );
      const operacion = await this.operaciones.anotar(
        turno,
        'CREAR',
        ids.map((id) => ({ id, antes: null })),
      );
      return this.motor.respuesta(turno, operacion, ids, [id_serie]);
    });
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

  /** Las clases de un pedido, una por fecha. */
  async planes(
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
