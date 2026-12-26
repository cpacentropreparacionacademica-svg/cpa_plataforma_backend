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
}

/** Un paquete sirve para clases desde el día en que se vendió hasta el día en que vence. */
const SIRVE = (paquete: string, fecha: string) =>
  `${paquete}.estado = 'VIGENTE' AND ${paquete}.fecha_venta <= ${fecha} AND COALESCE(${paquete}.vence, ${fecha}) >= ${fecha}`;

const RESERVADO = `SUM(CASE k.tipo WHEN 'RESERVA' THEN k.minutos WHEN 'DEVOLUCION' THEN k.minutos ELSE -k.minutos END)`;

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
        `SELECT p.id_paquete_alumno, p.minutos - p.reservados - p.usados - p.vencidos AS libres
           FROM contabilidad.paquete_alumno p
          WHERE p.id_estudiante = $1 AND ${SIRVE('p', '$2::date')} AND p.minutos > p.reservados + p.usados + p.vencidos
          ORDER BY p.vence NULLS LAST, p.id_paquete_alumno FOR UPDATE`,
        [idEstudiante, declaracion.fecha],
      )) as Array<{ id_paquete_alumno: string; libres: number }>;
      const disponibles = paquetes.reduce((total, { libres }) => total + libres, 0);
      if (disponibles < minutos) {
        throw regla(
          'SALDO_PAQUETE_INSUFICIENTE',
          'minutos_paquete',
          `Al alumno le quedan ${disponibles} minutos de paquete para esta fecha y pusiste ${minutos}. Cobra la diferencia o anótala en «Debe».`,
          index,
        );
      }
      let faltan = minutos;
      for (const { id_paquete_alumno, libres } of paquetes) {
        if (faltan === 0) break;
        const parte = Math.min(libres, faltan);
        await this.mover(manager, 'RESERVA', id_paquete_alumno, parte, declaracion);
        faltan -= parte;
      }
    }
  }

  async liberar(manager: EntityManager, declaracion: Documento): Promise<void> {
    for (const { id_paquete_alumno, minutos } of await this.tomados(manager, declaracion.id)) {
      await this.mover(manager, 'LIBERACION', id_paquete_alumno, minutos, declaracion);
    }
  }

  /** Lo reservado, valorado como si se consumiera ahora. Requiere los alumnos bloqueados. */
  async tomados(db: Db, idDeclaracion: string): Promise<ConsumoDePaquete[]> {
    return (await db.query(
      `SELECT p.id_paquete_alumno, p.id_estudiante::text, r.minutos,
              contabilidad.fn_paquete_valor(p.precio, p.minutos, p.usados + p.vencidos, p.valor_usado, r.minutos)::text AS valor
         FROM (SELECT k.id_paquete_alumno, ${RESERVADO}::int AS minutos FROM contabilidad.paquete_movimiento k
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
      `SELECT k.id_paquete_alumno, SUM(CASE k.tipo WHEN 'CONSUMO' THEN k.minutos ELSE -k.minutos END)::int AS minutos,
              SUM(CASE k.tipo WHEN 'CONSUMO' THEN k.valor ELSE -k.valor END)::text AS valor
         FROM contabilidad.paquete_movimiento k WHERE k.id_declaracion = $1 AND k.tipo IN ('CONSUMO', 'DEVOLUCION')
        GROUP BY 1 HAVING SUM(CASE k.tipo WHEN 'CONSUMO' THEN k.minutos ELSE -k.minutos END) > 0 ORDER BY 1`,
      [declaracion.id],
    )) as Array<{ id_paquete_alumno: string; minutos: number; valor: string }>;
    for (const { id_paquete_alumno, minutos, valor } of consumos) {
      await this.mover(manager, 'DEVOLUCION', id_paquete_alumno, minutos, declaracion, idReversion, valor);
    }
  }

  private async mover(
    manager: EntityManager,
    tipo: 'RESERVA' | 'LIBERACION' | 'CONSUMO' | 'DEVOLUCION',
    idPaquete: string,
    minutos: number,
    { id, fecha, idPersona }: Documento,
    idTransaccion: string | null = null,
    valor = '0',
  ): Promise<void> {
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento
         (id_paquete_alumno, tipo, minutos, valor, fecha, id_declaracion, id_transaccion, id_usuario)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [idPaquete, tipo, minutos, valor, fecha, id, idTransaccion, idPersona],
    );
  }
}

/** La declaración que mueve los minutos, y quién lo hace. */
export interface Documento {
  id: string;
  fecha: string;
  idPersona: string;
}
