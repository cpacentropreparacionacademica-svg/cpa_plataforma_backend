import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { falta } from '../agenda.errores';
import { aCentavos, aImporte } from '../dominio/dinero';
import { aMinutos } from '../dominio/fechas';
import type { Plan, Reglas } from '../dominio/tipos';
import type { RevisarCitaAgendaDto } from '../dto/citas.dto';
import { AcuerdosService } from './acuerdos.service';
import { Aviso, AvisosService } from './avisos.service';
import {
  alumnoNuevo,
  cambiaPrecio,
  empiezaAntes,
  lugaresPorComprobar,
  Paso,
  pasosDe,
  permitePasado,
  planDe,
  rebajaDe,
  seMueve,
} from './cita-plan';
import { AHORA } from './citas.lectura';
import { CambiarCitasService } from './cambiar-citas.service';
import { AlumnoFila, CitaFila, CitasRepository } from './citas.repository';
import { CrearCitasService } from './crear-citas.service';
import { OcupacionService, Revision } from './ocupacion.service';
import { PedidoService } from './pedido.service';
import { PrecioAlumno, PreciosService } from './precios.service';
import { ReglasService } from './reglas.service';
import type { Db, SesionAgenda } from './sesion-agenda.service';

interface Pedido {
  planes: Plan[];
  /** La cita que se edita. Sin ella, se está creando. */
  actual?: CitaFila;
  /** Lo que cambia: ella y, según el alcance, las de su serie. Vacío al crear. */
  pasos: Paso[];
}

/** Vista previa mientras la persona elige: dice lo mismo que diría guardar, sin guardar. */
@Injectable()
export class RevisarCitaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly repositorio: CitasRepository,
    private readonly altas: CrearCitasService,
    private readonly ocupacion: OcupacionService,
    private readonly pedidos: PedidoService,
    private readonly precios: PreciosService,
    private readonly avisos: AvisosService,
    private readonly reglas: ReglasService,
    private readonly cambios: CambiarCitasService,
    private readonly acuerdos: AcuerdosService,
  ) {}

  async revisar(sesion: SesionAgenda, cuerpo: RevisarCitaAgendaDto) {
    const db = this.dataSource;
    const [{ ahora }] = (await db.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const pedido = await this.pedido(db, sesion, cuerpo, ahora);
    const { planes, actual, pasos } = pedido;
    const reglas = await this.reglas.porFecha(
      db,
      planes.map(({ fecha }) => fecha),
    );
    if (!pasos.length) new Set(reglas.values()).forEach((delDia) => this.pedidos.horario(planes[0], delDia));
    for (const { plan } of pasos.filter(seMueve)) this.pedidos.horario(plan, reglas.get(plan.fecha) as Reglas);

    const { choques, alternativas } = await this.choques(db, sesion, pedido, ahora, reglas);
    const { alumnos, precio_alumno, sinTarifa } = await this.precio(sesion, pedido, reglas, cuerpo.acuerdos);
    const seAtrasa = !pasos.length || (empiezaAntes(pasos[0]) && !actual?.atraso_registrado);
    const avisos = (await this.avisos.de(db, planes, ahora)).filter(
      // Una hora pasada ya es choque: avisar además que es atrasada confunde.
      ({ tipo, fecha }) =>
        tipo !== 'ATRASADA' || (seAtrasa && !choques.some((x) => x.tipo === 'PASADO' && x.fecha === fecha)),
    );
    return {
      total_clases: planes.length,
      precio_alumno,
      alumnos,
      choques,
      avisos: [...sinTarifa, ...avisos],
      alternativas,
    };
  }

  private async pedido(db: Db, sesion: SesionAgenda, cuerpo: RevisarCitaAgendaDto, ahora: string): Promise<Pedido> {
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
    if (actual?.id_serie && (cuerpo.alcance ?? 'ESTA') !== 'ESTA') return this.serie(db, sesion, cuerpo, actual, ahora);
    const planes = await this.altas.planes(db, plan as Plan, cuerpo.repeticion, hoy);
    // El tutor ya no edita una clase de otro día: para él es como poner una nueva a esa hora.
    if (!previo || (sesion.soloLoMio && previo.fecha < hoy)) return { planes, actual, pasos: [] };
    return { planes, actual, pasos: [{ antes: actual, previo, plan: planes[0] }] };
  }

  /** Todas las que alcanza el cambio, corridas igual que al guardarlo. */
  private async serie(
    db: Db,
    sesion: SesionAgenda,
    { id_cita: _, alcance, saltar, ...cambios }: RevisarCitaAgendaDto,
    actual: CitaFila,
    ahora: string,
  ): Promise<Pedido> {
    const fecha = cambios.fecha && this.pedidos.fechaReal(cambios.fecha, 'fecha', ahora.slice(0, 10));
    const citas = await this.cambios.alcanzadas({ manager: db, sesion, ahora }, actual, alcance);
    const todos = pasosDe(actual, citas, cambios, fecha);
    const pasos = this.cambios.cambian(actual, todos, { saltar, version: actual.version });
    return { planes: pasos.map(({ plan }) => plan), actual, pasos };
  }

  private async choques(
    db: Db,
    sesion: SesionAgenda,
    { planes, actual, pasos }: Pedido,
    ahora: string,
    reglas: Map<string, Reglas>,
  ): Promise<Revision> {
    const permitido = permitePasado(sesion, planes.length);
    const lugares = pasos.length
      ? lugaresPorComprobar(pasos, planes.slice(pasos.length), ahora, permitido)
      : [{ planes, permitePasado: permitido }];
    const contexto = {
      ahora,
      ignorar: pasos.length ? pasos.map(({ antes }) => antes.id_cita) : actual ? [actual.id_cita] : [],
      cierre: (reglas.get(planes[0].fecha) as Reglas).hora_cierre,
    };
    let revision: Revision = { choques: [], alternativas: { id_aula: null, hora_inicio: null } };
    for (const lugar of lugares) {
      const otra = await this.ocupacion.revisar(db, sesion, lugar.planes, {
        ...contexto,
        permitePasado: lugar.permitePasado,
      });
      revision = {
        choques: [...revision.choques, ...otra.choques],
        alternativas: revision.choques.length ? revision.alternativas : otra.alternativas,
      };
    }
    return revision;
  }

  /** El precio de cada alumno en la primera clase, y aviso si a alguna le falta tarifa. */
  private async precio(
    sesion: SesionAgenda,
    { planes, pasos }: Pedido,
    reglas: Map<string, Reglas>,
    acuerdos: RevisarCitaAgendaDto['acuerdos'],
  ) {
    const { manager } = this.dataSource;
    const calcular = await this.precios.calcular(manager, planes, reglas);
    const misma = await this.precios.mismaMateria(manager, pasos);
    const pasoDe = new Map(pasos.map((paso) => [paso.plan, paso]));
    const actualDe = (plan: Plan, id: string | null) =>
      pasoDe.get(plan)?.antes.alumnos.find((a) => a.id_estudiante === id && a.estado !== 'RETIRADO');
    const de = (plan: Plan, id: string | null): PrecioAlumno | null => {
      const paso = pasoDe.get(plan);
      const congelado = paso && !cambiaPrecio(paso, misma) && actualDe(plan, id);
      return congelado || calcular(plan, id);
    };

    const [primera] = planes;
    const conPrecio = primera.alumnos.flatMap((id) => {
      const precio = de(primera, id);
      return precio ? [{ ...alumnoNuevo(id, precio), ...rebajaDe(actualDe(primera, id)) }] : [];
    });
    // Sin tarifa no hay de qué rebajar: ya sale como aviso.
    const sinPrecio = primera.alumnos.filter((id) => !de(primera, id));
    const conTarifa = acuerdos?.filter(({ id_estudiante }) => !sinPrecio.includes(id_estudiante));
    const [acordados] = conPrecio.length
      ? await this.acuerdos.aplicar({ manager, sesion }, [conPrecio], conTarifa, true)
      : [[]];
    const limite = (reglas.get(primera.fecha) as Reglas).rebaja_maxima_porcentaje;
    const alumnos = primera.alumnos.map((id) => {
      const alumno = acordados.find((a) => a.id_estudiante === id);
      return {
        id,
        precio: alumno?.precio ?? null,
        precio_si_falta: alumno?.precio_si_falta ?? null,
        ...acordadoDe(alumno, limite),
      };
    });
    const pendiente = planes.find((plan) => (plan.alumnos.length ? plan.alumnos : [null]).some((id) => !de(plan, id)));
    const sinTarifa: Aviso[] = pendiente
      ? [
          {
            fecha: pendiente.fecha,
            tipo: 'SIN_TARIFA',
            mensaje: 'Todavía no hay una tarifa registrada para esta clase: no se podrá guardar',
          },
        ]
      : [];
    const precio_alumno = (alumnos.length ? alumnos[0].precio : de(primera, null)?.precio) ?? null;
    return { alumnos, precio_alumno, sinTarifa };
  }
}

/** Lo que pagaría y cuánto quedaría por autorizar, con la misma cuenta que hace la base al guardar. */
function acordadoDe(alumno: AlumnoFila | undefined, limite: number) {
  const rebaja = aCentavos(alumno?.descuento_monto);
  const precio = aCentavos(alumno?.precio);
  // Una rebaja de antes que ya no cabe en el precio nuevo: guardar pide bajarla.
  if (!alumno || rebaja > precio) return { total_acordado: null, por_autorizar: null };
  const libre = Math.max(Math.floor((precio * limite) / 100), aCentavos(alumno.descuento_autorizado));
  return { total_acordado: aImporte(precio - rebaja), por_autorizar: aImporte(Math.max(rebaja - libre, 0)) };
}
