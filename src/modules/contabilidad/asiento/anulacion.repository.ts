import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Fila } from './asiento.types';

const ACTIVO = `lower(COALESCE(estado_registro, 'activo')) = 'activo'`;

/** TypeORM devuelve `[filas, cantidad]` en un UPDATE … RETURNING. */
function filasDe(resultado: unknown): Fila[] {
  const lista = resultado as unknown[];
  return (Array.isArray(lista[0]) ? lista[0] : lista) as Fila[];
}

/** SQL de la anulación. Cada método deshace una parte del documento original. */
@Injectable()
export class AnulacionRepository {
  /**
   * Bloquea el asiento: dos anulaciones simultáneas se ordenan aquí. Antes, el turno de la agenda,
   * porque puede anular clases como el parte, y la mercadería. El turno de la caja llega después,
   * con el asiento inverso: el mismo orden de quien vende, para no cruzarse con un cierre a la vez.
   */
  async bloquearAsiento(manager: EntityManager, id: number): Promise<Fila | undefined> {
    await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
    await this.bloquearInventario(manager, id);
    const filas = (await manager.query(
      `SELECT * FROM contabilidad.transaccion WHERE id_transaccion = $1 AND ${ACTIVO} FOR UPDATE`,
      [id],
    )) as Fila[];
    return filas[0];
  }

  async buscarReversion(manager: EntityManager, id: number): Promise<Fila | undefined> {
    const filas = (await manager.query(
      `SELECT * FROM contabilidad.transaccion WHERE id_transaccion_revertida = $1 AND ${ACTIVO} LIMIT 1`,
      [id],
    )) as Fila[];
    return filas[0];
  }

  /** El número con que se conoce el asiento en los libros. */
  async numeroDe(manager: EntityManager, id: number): Promise<string> {
    const [fila] = (await manager.query(`SELECT numero FROM contabilidad.asiento_numero WHERE id_transaccion = $1`, [
      id,
    ])) as Fila[];
    return String(fila?.numero ?? id);
  }

  async movimientosDe(manager: EntityManager, id: number): Promise<Fila[]> {
    return (await manager.query(
      `SELECT * FROM contabilidad.transaccion_movimiento_cuenta
        WHERE id_transaccion = $1 AND ${ACTIVO} ORDER BY id_movimiento`,
      [id],
    )) as Fila[];
  }

  async buscarVenta(manager: EntityManager, id: number): Promise<Fila | undefined> {
    const filas = (await manager.query(`SELECT * FROM contabilidad.transaccion_venta WHERE id_transaccion = $1`, [
      id,
    ])) as Fila[];
    return filas[0];
  }

  /** La mercadería de la venta, en el mismo orden en que la bloquea quien vende. */
  private async bloquearInventario(manager: EntityManager, id: number): Promise<void> {
    await manager.query(
      `SELECT 1 FROM inventario.bien
        WHERE id_bien IN (SELECT id_bien FROM inventario.movimiento_detalle WHERE id_transaccion = $1)
        ORDER BY id_bien FOR NO KEY UPDATE`,
      [id],
    );
  }

  /**
   * Devuelve la mercadería al mismo lote y al mismo costo con el que salió, ligada al
   * asiento inverso y al movimiento original.
   */
  async devolverInventario(manager: EntityManager, id: number, idReversion: number, fecha: string, user?: string) {
    // Lo devuelto debe poder verse y venderse: si el lote se dio de baja al agotarse, vuelve.
    await manager.query(
      `UPDATE inventario.bien_lote SET estado_registro = 'Activo', id_usuario_modificacion = $2
        WHERE id_lote IN (SELECT id_lote FROM inventario.movimiento_detalle WHERE id_transaccion = $1)
          AND NOT ${ACTIVO}`,
      [id, user ?? null],
    );
    return (await manager.query(
      `INSERT INTO inventario.movimiento_detalle
         (id_bien, id_lote, id_bien_instancia, cantidad, id_espacio_entrada, id_transaccion, costo_unitario,
          costo_total, fecha_movimiento, tipo_movimiento, id_movimiento_origen, id_usuario_creador)
       SELECT m.id_bien, m.id_lote, m.id_bien_instancia, m.cantidad, m.id_espacio_salida, $2, m.costo_unitario,
              COALESCE(m.costo_total, round(m.cantidad * m.costo_unitario, 2)),
              CASE WHEN $3::date = CURRENT_DATE THEN now() ELSE $3::date::timestamptz END, 'ENTRADA', m.id_movimiento, $4
         FROM inventario.movimiento_detalle m
        WHERE m.id_transaccion = $1
          AND inventario.fn_signo_movimiento(m.tipo_movimiento, m.id_espacio_entrada, m.id_espacio_salida, m.estado_registro) = -1
          AND NOT EXISTS (SELECT 1 FROM inventario.movimiento_detalle d WHERE d.id_movimiento_origen = m.id_movimiento)
        ORDER BY m.id_bien, m.id_movimiento
       RETURNING *`,
      [id, idReversion, fecha, user ?? null],
    )) as Fila[];
  }

  async anularVenta(manager: EntityManager, id: number, idReversion: number, motivo: string, user?: string) {
    const venta = filasDe(
      await manager.query(
        `UPDATE contabilidad.transaccion_venta
            SET estado_documento = 'ANULADO', estado_registro = 'Inactivo', id_transaccion_anulacion = $2,
                motivo_anulacion = $3, fecha_anulacion = now(), id_usuario_anulacion = $4, id_usuario_modificacion = $4
          WHERE id_transaccion = $1 RETURNING *`,
        [id, idReversion, motivo, user ?? null],
      ),
    )[0];
    for (const tabla of ['transaccion_detalle_venta', 'transaccion_detalle_costo']) {
      await manager.query(
        `UPDATE contabilidad.${tabla} SET estado_registro = 'Inactivo', id_usuario_modificacion = $2
          WHERE id_transaccion = $1 AND ${ACTIVO}`,
        [id, user ?? null],
      );
    }
    await manager.query(
      `UPDATE contabilidad.venta_clase_registro
          SET estado_proceso = 'ANULADO', estado_registro = 'Inactivo', id_usuario_modificacion = $2
        WHERE id_transaccion = $1 AND ${ACTIVO}`,
      [id, user ?? null],
    );
    return venta;
  }

  /**
   * Clases de la venta que deben anularse con ella. Una clase con otra venta vigente se
   * conserva: la clase existió y otro alumno la pagó.
   */
  async clasesPorAnular(manager: EntityManager, id: number, incluirPrevias: boolean): Promise<number[]> {
    const filas = (await manager.query(
      `SELECT c.id_clase
         FROM servicios_educativos.clase_por_hora c
        WHERE c.estado_operativo <> 'ANULADA'
          AND c.id_clase IN (
            SELECT v.id_clase_por_hora FROM contabilidad.transaccion_venta v WHERE v.id_transaccion = $1 AND $2
            UNION
            SELECT r.id_clase_por_hora FROM contabilidad.venta_clase_registro r
             WHERE r.id_transaccion = $1
               AND COALESCE(r.payload_original->>'id_clase_por_hora', r.payload_original->>'id_clase', '') = '')
          AND NOT EXISTS (
            SELECT 1 FROM contabilidad.transaccion_venta otra
             WHERE otra.id_clase_por_hora = c.id_clase AND otra.id_transaccion <> $1
               AND otra.estado_documento = 'CONTABILIZADO'
               AND lower(COALESCE(otra.estado_registro, 'activo')) = 'activo')
        ORDER BY c.id_clase FOR UPDATE OF c`,
      [id, incluirPrevias],
    )) as Array<{ id_clase: unknown }>;
    return filas.map((fila) => Number(fila.id_clase));
  }

  async claseEnPlanilla(manager: EntityManager, idClase: number): Promise<Fila | undefined> {
    const filas = (await manager.query(
      `SELECT p.id_pago_tutor, p.estado_pago
         FROM contabilidad.pago_tutor_detalle d
         JOIN contabilidad.pago_tutor p ON p.id_pago_tutor = d.id_pago_tutor
        WHERE d.id_clase = $1 AND p.estado_pago <> 'ANULADO' LIMIT 1`,
      [idClase],
    )) as Fila[];
    return filas[0];
  }

  async anularClase(manager: EntityManager, idClase: number, user?: string): Promise<void> {
    await manager.query(
      `UPDATE servicios_educativos.clase_por_hora
          SET estado_operativo = 'ANULADA',
              hora_salida = COALESCE(hora_salida, GREATEST(now()::timestamp, hora_llegada + interval '1 minute')),
              id_usuario_modificacion = $2
        WHERE id_clase = $1`,
      [idClase, user ?? null],
    );
  }

  async anularPagoEmpleado(manager: EntityManager, id: number, user?: string): Promise<Fila | undefined> {
    return filasDe(
      await manager.query(
        `UPDATE administracion.empleado_registro_pago
            SET estado_pago = 'ANULADO', id_usuario_modificacion = $2
          WHERE id_transaccion = $1 AND estado_pago = 'PAGADO' RETURNING *`,
        [id, user ?? null],
      ),
    )[0];
  }
}
