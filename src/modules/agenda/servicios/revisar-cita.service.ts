import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { falta } from '../agenda.errores';
import { aMinutos } from '../dominio/fechas';
import type { Plan, Reglas } from '../dominio/tipos';
import type { RevisarCitaAgendaDto } from '../dto/citas.dto';
import { Aviso, AvisosService } from './avisos.service';
import {
  cambiaPrecio,
  empiezaAntes,
  lugaresPorComprobar,
  Movimiento,
  permitePasado,
  planDe,
  seMueve,
} from './cita-plan';
import { AHORA } from './citas.lectura';
import { CitaFila, CitasRepository } from './citas.repository';
import { CrearCitasService } from './crear-citas.service';
import { OcupacionService, Revision } from './ocupacion.service';
import { PedidoService } from './pedido.service';
import { PreciosService } from './precios.service';
import { ReglasService } from './reglas.service';
import type { Db, SesionAgenda } from './sesion-agenda.service';

interface Pedido {
  planes: Plan[];
  /** La cita que se edita. Sin ella, se está creando. */
  actual?: CitaFila;
  paso?: Movimiento;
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
  ) {}

  async revisar(sesion: SesionAgenda, cuerpo: RevisarCitaAgendaDto) {
    const db = this.dataSource;
    const [{ ahora }] = (await db.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const pedido = await this.pedido(db, sesion, cuerpo, ahora.slice(0, 10));
    const { planes, actual, paso } = pedido;
    const reglas = await this.reglas.porFecha(
      db,
      planes.map(({ fecha }) => fecha),
    );
    if (!paso) new Set(reglas.values()).forEach((delDia) => this.pedidos.horario(planes[0], delDia));
    else if (seMueve(paso)) this.pedidos.horario(paso.plan, reglas.get(paso.plan.fecha) as Reglas);

    const { choques, alternativas } = await this.choques(db, sesion, pedido, ahora, reglas);
    const { alumnos, precio_alumno, sinTarifa } = await this.precio(db, pedido, reglas);
    const seAtrasa = !paso || (empiezaAntes(paso) && !actual?.atraso_registrado);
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

  private async pedido(db: Db, sesion: SesionAgenda, cuerpo: RevisarCitaAgendaDto, hoy: string): Promise<Pedido> {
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
    const planes = await this.altas.planes(db, plan as Plan, cuerpo.repeticion, hoy);
    // El tutor ya no edita una clase de otro día: para él es como poner una nueva a esa hora.
    if (!previo || (sesion.soloLoMio && previo.fecha < hoy)) return { planes, actual };
    return { planes, actual, paso: { previo, plan: planes[0] } };
  }

  private async choques(
    db: Db,
    sesion: SesionAgenda,
    { planes, actual, paso }: Pedido,
    ahora: string,
    reglas: Map<string, Reglas>,
  ): Promise<Revision> {
    const permitido = permitePasado(sesion, planes.length);
    const lugares = paso
      ? lugaresPorComprobar([paso], planes.slice(1), ahora, permitido)
      : [{ planes, permitePasado: permitido }];
    const contexto = {
      ahora,
      ignorar: actual ? [actual.id_cita] : [],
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
  private async precio(db: Db, { planes, actual, paso }: Pedido, reglas: Map<string, Reglas>) {
    const calcular = await this.precios.calcular(db, planes, reglas);
    const congelados = paso && !cambiaPrecio(paso) ? (actual as CitaFila).alumnos : [];
    const de = (plan: Plan, id: string | null) =>
      (plan === planes[0] && congelados.find((a) => a.id_estudiante === id && a.estado !== 'RETIRADO')) ||
      calcular(plan, id);
    const alumnos = planes[0].alumnos.map((id) => {
      const precio = de(planes[0], id);
      return { id, precio: precio?.precio ?? null, precio_si_falta: precio?.precio_si_falta ?? null };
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
    const precio_alumno = (alumnos.length ? alumnos[0].precio : de(planes[0], null)?.precio) ?? null;
    return { alumnos, precio_alumno, sinTarifa };
  }
}
