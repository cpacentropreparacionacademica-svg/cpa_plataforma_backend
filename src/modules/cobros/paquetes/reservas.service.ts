import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { regla } from '../../agenda/agenda.errores';
import { AlumnoDeCita, llaveDeSaldo } from '../../agenda/union-cobro';
import type { Db } from '../cobros.comun';

export interface PedidoDeMinutos {
  idEstudiante: string;
  minutos: number;
  index: number;
}

/** Lo que una declaración tiene tomado de cada paquete, con lo que costaron esas horas. */
export interface ConsumoDePaquete {
  id_paquete_alumno: string;
  id_estudiante: string;
  minutos: number;
  valor: string;
  /** Con qué fecha entró su venta a los libros. */
  fecha_contable: string | null;
}

/**
 * Un paquete sirve para clases desde el día en que se vendió hasta el día en que vence, también
 * mientras se confirma su dinero. Observado no: nadie sabe todavía si se cobró.
 */
export const EN_USO = (paquete: string) => `${paquete}.estado IN ('VIGENTE', 'POR_CONFIRMAR')`;
/** Las que alguien ya compró, aunque se haya observado su cobro: no se piden otra vez en dinero mientras se corrige. */
export const COMPRADO = (paquete: string) => `${paquete}.estado IN ('VIGENTE', 'POR_CONFIRMAR', 'OBSERVADO')`;
export const VALE = (paquete: string, fecha: string) =>
  `${paquete}.fecha_venta <= ${fecha} AND COALESCE(${paquete}.vence, ${fecha}) >= ${fecha}`;
const SIRVE = (paquete: string, fecha: string) => `${EN_USO(paquete)} AND ${VALE(paquete, fecha)}`;
export const PRIMERO_EL_QUE_VENCE = 'p.vence NULLS LAST, p.id_paquete_alumno';

/** Toma `minutos` de los paquetes en el orden en que vienen. `faltan`: lo que no alcanzaron. */
export function repartirMinutos(paquetes: Array<{ id: string; libres: number }>, minutos: number) {
  const partes: Array<{ id: string; minutos: number }> = [];
  let faltan = minutos;
  for (const { id, libres } of paquetes) {
    const parte = Math.min(libres, faltan);
    if (parte > 0) partes.push({ id, minutos: parte });
    faltan -= Math.max(parte, 0);
  }
  return { partes, faltan };
}

const NETO = (que: 'minutos' | 'valor') =>
  `SUM(CASE WHEN k.tipo IN ('RESERVA', 'DEVOLUCION') THEN k.${que} ELSE -k.${que} END)`;
const RESERVADO = NETO('minutos');

/**
 * Los minutos de paquete de una declaración: se reservan al declarar y se consumen al confirmar.
 * Reservar impide que dos clases sin confirmar cuenten con la misma hora; consumir después deja
 * que el asiento nazca una sola vez, con lo que el contador aceptó.
 */
@Injectable()
export class ReservasService {
  async saldos(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, number>> {
    if (!alumnos.length) return new Map();
    const filas = (await db.query(
      `SELECT x.cita, x.alumno, (
                SELECT COALESCE(SUM(p.minutos - p.reservados - p.usados - p.vencidos), 0) FROM contabilidad.paquete_alumno p
                 WHERE p.id_estudiante = x.alumno::bigint AND ${SIRVE('p', 'x.fecha')}
              ) + (
                SELECT COALESCE(${RESERVADO}, 0) FROM contabilidad.declaracion_cobro d
                  JOIN contabilidad.paquete_movimiento k USING (id_declaracion)
                  JOIN contabilidad.paquete_alumno p USING (id_paquete_alumno)
                 WHERE d.id_cita = x.cita::bigint AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA') AND p.id_estudiante = x.alumno::bigint
                   AND k.tipo IN ('RESERVA', 'LIBERACION', 'CONSUMO', 'DEVOLUCION')
              ) AS minutos
         FROM unnest($1::text[], $2::text[], $3::date[]) AS x(cita, alumno, fecha)`,
      [alumnos.map((a) => a.idCita), alumnos.map((a) => a.idEstudiante), alumnos.map((a) => a.fecha)],
    )) as Array<{ cita: string; alumno: string; minutos: string }>;
    return new Map(filas.map(({ cita, alumno, minutos }) => [llaveDeSaldo(cita, alumno), Number(minutos)]));
  }

  /** Toma los minutos empezando por el paquete que vence antes. Requiere los alumnos bloqueados. */
  async reservar(manager: EntityManager, declaracion: Documento, pedidos: PedidoDeMinutos[]): Promise<void> {
    for (const { idEstudiante, minutos, index } of pedidos) {
      if (minutos === 0) continue;
      const paquetes = (await manager.query(
        `SELECT p.id_paquete_alumno::text AS id, p.minutos - p.reservados - p.usados - p.vencidos AS libres
           FROM contabilidad.paquete_alumno p
          WHERE p.id_estudiante = $1 AND ${SIRVE('p', '$2::date')} AND p.minutos > p.reservados + p.usados + p.vencidos
          ORDER BY ${PRIMERO_EL_QUE_VENCE} FOR UPDATE`,
        [idEstudiante, declaracion.fecha],
      )) as Array<{ id: string; libres: number }>;
      const { partes, faltan } = repartirMinutos(paquetes, minutos);
      if (faltan) {
        throw regla(
          'SALDO_PAQUETE_INSUFICIENTE',
          'minutos_paquete',
          `Al alumno le quedan ${minutos - faltan} minutos de paquete para esta fecha y pusiste ${minutos}. Cobra la diferencia o anótala en «Debe».`,
          index,
        );
      }
      for (const parte of partes) await this.mover(manager, 'RESERVA', parte.id, parte.minutos, declaracion);
    }
  }

  async liberar(manager: EntityManager, declaracion: Documento): Promise<void> {
    for (const { id_paquete_alumno, minutos } of await this.tomados(manager, declaracion.id)) {
      await this.mover(manager, 'LIBERACION', id_paquete_alumno, minutos, declaracion);
    }
  }

  /** Lo reservado, con el valor que se le fijó entonces. Requiere los alumnos bloqueados. */
  async tomados(db: Db, idDeclaracion: string): Promise<ConsumoDePaquete[]> {
    return (await db.query(
      `SELECT p.id_paquete_alumno, p.id_estudiante::text, r.minutos, r.valor::text, p.fecha_contable::text
         FROM (SELECT k.id_paquete_alumno, ${RESERVADO}::int AS minutos, ${NETO('valor')} AS valor FROM contabilidad.paquete_movimiento k
                WHERE k.id_declaracion = $1 GROUP BY 1) r
         JOIN contabilidad.paquete_alumno p USING (id_paquete_alumno)
        WHERE r.minutos > 0 ORDER BY p.id_paquete_alumno`,
      [idDeclaracion],
    )) as ConsumoDePaquete[];
  }

  async consumir(
    manager: EntityManager,
    declaracion: Documento,
    consumos: ConsumoDePaquete[],
    idTransaccion: string | null,
  ): Promise<void> {
    for (const { id_paquete_alumno, minutos } of consumos) {
      await this.mover(manager, 'CONSUMO', id_paquete_alumno, minutos, declaracion, idTransaccion);
    }
  }

  /** Se anuló la confirmación: los mismos minutos y el mismo valor vuelven a estar reservados. */
  async devolver(manager: EntityManager, declaracion: Documento, idReversion: string | null): Promise<void> {
    const consumos = (await manager.query(
      `SELECT k.id_paquete_alumno, SUM(CASE k.tipo WHEN 'CONSUMO' THEN k.minutos ELSE -k.minutos END)::int AS minutos FROM contabilidad.paquete_movimiento k WHERE k.id_declaracion = $1 AND k.tipo IN ('CONSUMO', 'DEVOLUCION')
        GROUP BY 1 HAVING SUM(CASE k.tipo WHEN 'CONSUMO' THEN k.minutos ELSE -k.minutos END) > 0 ORDER BY 1`,
      [declaracion.id],
    )) as Array<{ id_paquete_alumno: string; minutos: number }>;
    for (const { id_paquete_alumno, minutos } of consumos) {
      await this.mover(manager, 'DEVOLUCION', id_paquete_alumno, minutos, declaracion, idReversion);
    }
  }

  private async mover(
    manager: EntityManager,
    tipo: 'RESERVA' | 'LIBERACION' | 'CONSUMO' | 'DEVOLUCION',
    idPaquete: string,
    minutos: number,
    { id, fecha, idPersona }: Documento,
    idTransaccion: string | null = null,
  ): Promise<void> {
    // El valor lo pone la base: lo fija al reservar y acompaña a esos minutos.
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, id_declaracion, id_transaccion, id_usuario)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [idPaquete, tipo, minutos, fecha, id, idTransaccion, idPersona],
    );
  }
}

/** La declaración que mueve los minutos, y quién lo hace. */
export interface Documento {
  id: string;
  fecha: string;
  idPersona: string;
}
