import { Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ClaseAsiento, conflicto, Fila, Gestion, Linea, Mes } from './gestion.comun';

export const nombreDe = (alias: string) => `NULLIF(CONCAT_WS(' ', ${alias}.nombres, ${alias}.apellidos), '')`;

const GESTION = `SELECT g.id_gestion::text, g.anio, g.fecha_inicio::text, g.fecha_fin::text, g.estado, g.version_fila,
         NOT EXISTS (SELECT 1 FROM contabilidad.gestion_contable a WHERE a.fecha_fin < g.fecha_inicio) AS es_primera
    FROM contabilidad.gestion_contable g`;

export interface Cabecera {
  fecha: string;
  subTipo: string;
  glosa: string;
  usuario: string;
}

/** Lectura y escritura de la gestión y de sus asientos, siempre dentro de la transacción de quien llama. */
@Injectable()
export class GestionRepository {
  /** `bloquear`: nadie cierra, reabre ni corrige la misma gestión a la vez. */
  async obtener(manager: EntityManager, id: string, bloquear = false): Promise<Gestion> {
    const [gestion] = (await manager.query(`${GESTION} WHERE g.id_gestion = $1 ${bloquear ? 'FOR UPDATE OF g' : ''}`, [
      id,
    ])) as Gestion[];
    if (!gestion) throw new NotFoundException('No existe esa gestión contable.');
    return gestion;
  }

  async todas(manager: EntityManager): Promise<Gestion[]> {
    return (await manager.query(`${GESTION} ORDER BY g.fecha_inicio DESC`)) as Gestion[];
  }

  /** APERTURA: puede registrar subtipos reservados. PAQUETE: además entra en meses cerrados. */
  async iniciarMotor(manager: EntityManager, modo: 'APERTURA' | 'PAQUETE'): Promise<void> {
    await manager.query(`SELECT contabilidad.fn_iniciar_motor_gestion($1)`, [modo]);
  }

  /** Meses de la gestión: agrega los que faltan y conserva los que ya había, con su estado. */
  async completarMeses(manager: EntityManager, gestion: Gestion, usuario?: string): Promise<void> {
    await manager.query(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, id_usuario_creador)
       SELECT to_char(m, 'YYYY-MM'), EXTRACT(year FROM m), EXTRACT(month FROM m), m::date,
              (m + interval '1 month' - interval '1 day')::date, 'ABIERTO', $3
         FROM generate_series($1::timestamp, $2::timestamp, interval '1 month') m
        WHERE NOT EXISTS (SELECT 1 FROM contabilidad.periodo_contable p
                           WHERE m::date BETWEEN p.fecha_inicio AND p.fecha_fin
                             AND lower(COALESCE(p.estado_registro, 'activo')) = 'activo')
        ORDER BY m`,
      [gestion.fecha_inicio, gestion.fecha_fin, usuario ?? null],
    );
  }

  async crear(manager: EntityManager, inicio: string, fin: string, usuario?: string): Promise<Gestion> {
    const [{ id }] = (await manager.query(
      `INSERT INTO contabilidad.gestion_contable (fecha_inicio, fecha_fin, creado_por)
       VALUES ($1, $2, $3) RETURNING id_gestion AS id`,
      [inicio, fin, usuario ?? null],
    )) as Array<{ id: string }>;
    const gestion = await this.obtener(manager, id, true);
    await this.completarMeses(manager, gestion, usuario);
    return gestion;
  }

  /** Cabecera y líneas en dos sentencias, sin importar cuántas cuentas haya. */
  async insertarAsiento(manager: EntityManager, cabecera: Cabecera, lineas: Linea[]): Promise<string> {
    const [{ id }] = (await manager.query(
      `INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, sub_tipo_transaccion, glosa, id_usuario_creador)
       VALUES ($1, 'GENERAL', $2, $3, $4) RETURNING id_transaccion AS id`,
      [cabecera.fecha, cabecera.subTipo, cabecera.glosa.slice(0, 300), cabecera.usuario],
    )) as Array<{ id: string }>;
    await manager.query(
      `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber, id_usuario_creador)
       SELECT $1, x.id_cuenta, x.debe, x.haber, $3
         FROM ROWS FROM (json_to_recordset($2::json) AS (id_cuenta bigint, debe numeric, haber numeric)) WITH ORDINALITY AS x(id_cuenta, debe, haber, orden)
        ORDER BY x.orden`,
      [id, JSON.stringify(lineas), cabecera.usuario],
    );
    return id;
  }

  /** Asiento inverso con la misma fecha: la corrección queda en el mismo mes que lo corregido. */
  async revertirAsiento(manager: EntityManager, id: string, motivo: string, usuario: string): Promise<string> {
    const [{ inverso }] = (await manager.query(
      `INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, sub_tipo_transaccion, glosa, id_usuario_creador,
              id_transaccion_revertida, motivo_reversion, fecha_reversion, id_usuario_reversion)
       SELECT fecha_transaccion, tipo_transaccion, 'REVERSO', left(concat('Reversión: ', glosa, ' - ', $2::text), 300), $3,
              id_transaccion, $2, now(), $3
         FROM contabilidad.transaccion WHERE id_transaccion = $1 RETURNING id_transaccion AS inverso`,
      [id, motivo, usuario],
    )) as Array<{ inverso: string }>;
    await manager.query(
      `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber, id_usuario_creador)
       SELECT $2, id_cuenta, haber, debe, $3 FROM contabilidad.transaccion_movimiento_cuenta
        WHERE id_transaccion = $1 AND lower(COALESCE(estado_registro, 'activo')) = 'activo' ORDER BY id_movimiento`,
      [id, inverso, usuario],
    );
    return inverso;
  }

  async vincular(
    manager: EntityManager,
    asiento: { id: string; idGestion: string; clase: ClaseAsiento; idCierre?: string; vigente?: boolean },
  ): Promise<void> {
    await manager.query(
      `INSERT INTO contabilidad.asiento_de_gestion (id_transaccion, id_gestion, clase, id_cierre, vigente)
       VALUES ($1, $2, $3, $4, $5)`,
      [asiento.id, asiento.idGestion, asiento.clase, asiento.idCierre ?? null, asiento.vigente ?? true],
    );
  }

  async retirar(manager: EntityManager, id: string): Promise<void> {
    await manager.query(`UPDATE contabilidad.asiento_de_gestion SET vigente = false WHERE id_transaccion = $1`, [id]);
  }

  /** El número se asigna al confirmar; quien lo muestra en la respuesta lo adelanta. */
  async asignarNumeros(manager: EntityManager): Promise<void> {
    await manager.query(`SET CONSTRAINTS contabilidad.trg_numerar_asiento IMMEDIATE`);
    await manager.query(`SET CONSTRAINTS contabilidad.trg_numerar_asiento DEFERRED`);
  }

  async apertura(manager: EntityManager, idGestion: string): Promise<Fila | null> {
    const [fila] = (await manager.query(
      `SELECT a.id_transaccion::text, n.numero, t.fecha_transaccion::text AS fecha, a.clase, t.glosa
         FROM contabilidad.asiento_de_gestion a
         JOIN contabilidad.transaccion t USING (id_transaccion)
         LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
        WHERE a.id_gestion = $1 AND a.vigente AND a.clase IN ('APERTURA_INICIAL', 'APERTURA')`,
      [idGestion],
    )) as Fila[];
    return fila ?? null;
  }

  async cuentasDeResultado(manager: EntityManager): Promise<{ gestion: string | null; acumulado: string | null }> {
    const [fila] = (await manager.query(
      `SELECT MAX(c.id_cuenta) FILTER (WHERE o.codigo = 'RESULTADO_GESTION')::text AS gestion,
              MAX(c.id_cuenta) FILTER (WHERE o.codigo = 'RESULTADO_ACUMULADO')::text AS acumulado
         FROM contabilidad.configuracion_cuenta_operativa o
         JOIN contabilidad.cuenta c ON c.id_cuenta = o.id_cuenta AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
        WHERE o.codigo IN ('RESULTADO_GESTION', 'RESULTADO_ACUMULADO')
          AND lower(COALESCE(o.estado_registro, 'activo')) = 'activo'`,
    )) as Array<{ gestion: string | null; acumulado: string | null }>;
    return fila;
  }

  async meses(manager: EntityManager, gestion: Gestion, bloquear = false): Promise<Mes[]> {
    return (await manager.query(
      `SELECT id_periodo::text AS id, codigo, estado FROM contabilidad.periodo_contable
        WHERE fecha_inicio BETWEEN $1 AND $2 AND lower(COALESCE(estado_registro, 'activo')) = 'activo'
        ORDER BY fecha_inicio ${bloquear ? 'FOR UPDATE' : ''}`,
      [gestion.fecha_inicio, gestion.fecha_fin],
    )) as Mes[];
  }

  /** Las migraciones 070-079 pueden haber llegado después: sin la excepción se perdería la antigüedad de las deudas. */
  async exigirAjustada(manager: EntityManager): Promise<void> {
    const [{ ajustada }] = (await manager.query(`SELECT contabilidad.fn_gestion_ajustada() AS ajustada`)) as Array<{
      ajustada: boolean;
    }>;
    if (!ajustada) {
      throw conflicto(
        'INSTALACION_INCOMPLETA',
        'Falta terminar una actualización del sistema antes de cerrar gestiones. Avisa a soporte.',
      );
    }
  }
}
