import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { bloquearAlumnos, conflicto, siguienteNumero } from '../cobros.comun';
import type { Pago } from '../dominio/pago-de-cobro';
import { VentaPaquetesService } from '../paquetes/venta-paquetes.service';
import { CobroFila, CobroLectura, RebajaDelCobro } from './cobro.lectura';
import type { PaqueteDelCobro, Renglon } from './cobro-renglones.service';

interface Documento {
  id: string;
  alumno: string | null;
  fecha: string;
  idPersona: string;
}

/** Lo que se guarda de un cobro. Quien llama ya tomó los bloqueos y comprobó las reglas. */
@Injectable()
export class CobroEscritura {
  constructor(
    private readonly lectura: CobroLectura,
    private readonly ventaDePaquetes: VentaPaquetesService,
  ) {}

  /** El cobro y su alumno, en ese orden, y cómo quedó mientras se esperaba. */
  async bloquear(manager: EntityManager, id: string): Promise<CobroFila> {
    await manager.query(`SELECT 1 FROM contabilidad.cobro_caja WHERE id_cobro = $1 FOR UPDATE`, [id]);
    const fila = await this.lectura.fila(manager, id);
    if (!fila.alumno) return fila;
    await bloquearAlumnos(manager, [fila.alumno.id]);
    // Sus rebajas y sus paquetes cambian con el alumno bloqueado.
    return this.lectura.fila(manager, id);
  }

  async insertar(
    manager: EntityManager,
    cobro: {
      numero: string;
      alumno: string | null;
      idTienda: number | null;
      fecha: string;
      total: number;
      pago: Pago;
      observacion: string | null;
      idPersona: string;
    },
  ): Promise<string> {
    const { pago } = cobro;
    const [{ id }] = (await manager.query(
      `INSERT INTO contabilidad.cobro_caja (numero, id_estudiante, id_tienda, fecha, total, efectivo, vuelto, qr, referencia_qr, saldo_a_favor,
         debe, queda_a_favor, observacion, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id_cobro::text AS id`,
      [
        ...[cobro.numero, cobro.alumno, cobro.idTienda, cobro.fecha, aImporte(cobro.total), ...this.pago(pago)],
        ...[cobro.observacion, cobro.idPersona],
      ],
    )) as Array<{ id: string }>;
    return id;
  }

  async actualizar(
    manager: EntityManager,
    id: string,
    cobro: {
      version: number;
      total: number;
      pago: Pago;
      observacion: string | null;
      motivo: string | null;
      idPersona: string;
    },
  ): Promise<void> {
    await manager.query(
      `UPDATE contabilidad.cobro_caja SET version = $2, total = $3, efectivo = $4, vuelto = $5, qr = $6, referencia_qr = $7, saldo_a_favor = $8,
              debe = $9, queda_a_favor = $10, observacion = $11, motivo_correccion = $12, id_usuario_modificacion = $13, estado = 'POR_REVISAR',
              motivo_observado = NULL
        WHERE id_cobro = $1`,
      [
        ...[id, cobro.version, aImporte(cobro.total), ...this.pago(cobro.pago)],
        ...[cobro.observacion, cobro.motivo, cobro.idPersona],
      ],
    );
  }

  /** Al insertarlos, la base aparta cada deuda y cada producto. */
  async renglones(manager: EntityManager, cobro: Documento & { version: number }, renglones: Renglon[]): Promise<void> {
    for (const [orden, renglon] of renglones.entries()) {
      const { paquete } = renglon;
      // Lo que espera confirmación se guarda como lo que es: un anticipo, de su clase si la tiene.
      const tipo = renglon.tipo !== 'POR_CONFIRMAR' ? renglon.tipo : renglon.id_cita ? 'CLASE' : 'ANTICIPO';
      const idPaquete =
        paquete && cobro.alumno
          ? await this.ventaDePaquetes.venderEnCobro(manager, paquete, {
              ...{ idEstudiante: cobro.alumno, fecha: cobro.fecha, idPersona: cobro.idPersona, idCobro: cobro.id },
              ...{ vence: paquete.vence, debe: renglon.debe ?? 0 },
            })
          : (renglon.id_paquete_alumno ?? null);
      await manager.query(
        `INSERT INTO contabilidad.cobro_caja_renglon (id_cobro, version, orden, tipo, concepto, importe, id_partida, id_cita, id_paquete_alumno,
           id_bien, cantidad, precio_unitario, id_castigo, clase_cargo, fecha_origen, debe, precio_lista, id_declaracion, saldo_declarado)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
           (SELECT a.saldo_a_favor FROM contabilidad.declaracion_alumno a JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
             WHERE a.id_declaracion = $18 AND a.id_estudiante = $19))`,
        [
          ...[cobro.id, cobro.version, orden, tipo, renglon.concepto, aImporte(renglon.importe)],
          ...[renglon.id_partida ?? null, renglon.id_cita ?? null, idPaquete, renglon.bien?.idBien ?? null],
          ...[renglon.cantidad ?? null, renglon.precio ? aImporte(renglon.precio) : null, renglon.id_castigo ?? null],
          ...[renglon.clase ?? null, renglon.fecha_origen ?? null],
          // Lo que debe un paquete está en el paquete.
          renglon.tipo === 'PAQUETE' || renglon.debe === undefined ? null : aImporte(renglon.debe),
          renglon.precioLista ? aImporte(renglon.precioLista) : null,
          renglon.id_declaracion ?? null,
          cobro.alumno,
        ],
      );
    }
  }

  /** Las que siguen iguales desde la versión anterior no se vuelven a escribir. */
  async rebajas(manager: EntityManager, cobro: Documento, renglones: Renglon[]): Promise<void> {
    const vivas = (await manager.query(
      `SELECT id_partida::text FROM contabilidad.rebaja_deuda WHERE id_cobro = $1 AND estado IN ('POR_AUTORIZAR', 'POR_REVISAR')`,
      [cobro.id],
    )) as Array<{ id_partida: string }>;
    for (const { id_partida, rebaja } of renglones) {
      if (!rebaja || vivas.some((viva) => viva.id_partida === id_partida)) continue;
      await manager.query(
        `INSERT INTO contabilidad.rebaja_deuda (numero, id_estudiante, id_partida, id_cobro, fecha, importe, motivo, estado, sobre_el_limite, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          await siguienteNumero(manager, 'RB', cobro.fecha),
          ...[cobro.alumno, id_partida, cobro.id, cobro.fecha, aImporte(rebaja.importe), rebaja.motivo],
          ...[rebaja.sobreElLimite ? 'POR_AUTORIZAR' : 'POR_REVISAR', rebaja.sobreElLimite, cobro.idPersona],
        ],
      );
    }
  }

  /** Lo que ya no está en la nueva versión, o cambió de importe, deja de apartar. */
  async soltarRebajas(manager: EntityManager, antes: RebajaDelCobro[], renglones: Renglon[], idPersona: string) {
    const sobran = antes.filter(
      ({ estado, id_partida, importe }) =>
        ['POR_AUTORIZAR', 'POR_REVISAR'].includes(estado) &&
        !renglones.some((r) => r.id_partida === id_partida && r.rebaja?.importe === aCentavos(importe)),
    );
    await this.anularRebajas(manager, sobran, 'El cobro se corrigió', idPersona);
  }

  async anularRebajas(manager: EntityManager, rebajas: Array<{ id: string }>, motivo: string, idPersona: string) {
    if (!rebajas.length) return;
    await manager.query(
      `UPDATE contabilidad.rebaja_deuda SET estado = 'ANULADA', resuelta_motivo = $2, id_usuario_modificacion = $3 WHERE id_rebaja = ANY ($1::bigint[])`,
      [rebajas.map(({ id }) => id), motivo, idPersona],
    );
  }

  async paquetes(manager: EntityManager, idCobro: string): Promise<PaqueteDelCobro[]> {
    return (await manager.query(
      `SELECT id_paquete_alumno::text AS id, id_paquete::text, nombre, precio::text, estado, numero, reservados + usados + vencidos AS tomados
         FROM contabilidad.paquete_alumno WHERE id_cobro = $1 AND estado <> 'ANULADO' ORDER BY id_paquete_alumno`,
      [idCobro],
    )) as PaqueteDelCobro[];
  }

  /** Los que siguen en el cobro se conservan, con sus horas ya reservadas; los que ya no, se deshacen. */
  async corregirPaquetes(
    manager: EntityManager,
    vendidos: PaqueteDelCobro[],
    renglones: Renglon[],
    { hoy, idPersona }: { hoy: string; idPersona: string },
  ): Promise<void> {
    for (const paquete of vendidos) {
      const sigue = renglones.find(({ id_paquete_alumno }) => id_paquete_alumno === paquete.id);
      if (!sigue) {
        await this.anularPaquete(manager, paquete, hoy, idPersona, 'El cobro se corrigió');
        continue;
      }
      if (paquete.estado === 'OBSERVADO') await this.kardex(manager, paquete.id, 'CORRECCION', hoy, idPersona);
      await manager.query(
        `UPDATE contabilidad.paquete_alumno SET debe = $2, id_usuario_modificacion = $3 WHERE id_paquete_alumno = $1 AND debe <> $2`,
        [paquete.id, aImporte(sigue.debe ?? 0), idPersona],
      );
    }
  }

  async anularPaquete(
    manager: EntityManager,
    paquete: PaqueteDelCobro,
    fecha: string,
    idPersona: string,
    motivo: string,
    idTransaccion: string | null = null,
  ): Promise<void> {
    if (paquete.tomados > 0) {
      throw conflicto(
        'PAQUETE_USADO',
        `El paquete ${paquete.numero} tiene horas usadas, reservadas o vencidas. Anula o corrige primero esas clases.`,
      );
    }
    await this.kardex(manager, paquete.id, 'ANULACION', fecha, idPersona, motivo, idTransaccion);
  }

  /** El kardex cambia el estado del paquete. Al anular salen todos sus minutos. */
  async kardex(
    manager: EntityManager,
    idPaquete: string,
    tipo: 'CONFIRMACION' | 'OBSERVACION' | 'CORRECCION' | 'ANULACION',
    fecha: string,
    idPersona: string,
    motivo: string | null = null,
    idTransaccion: string | null = null,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, valor, fecha, motivo, id_transaccion, id_usuario)
       SELECT id_paquete_alumno, $2::text, CASE $2::text WHEN 'ANULACION' THEN minutos ELSE 0 END, CASE $2::text WHEN 'ANULACION' THEN precio ELSE 0 END,
              $3, left($4, 200), $5, $6 FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1`,
      [idPaquete, tipo, fecha, motivo, idTransaccion, idPersona],
    );
  }

  private pago({ efectivo, vuelto, qr, referencia, aFavor, debe, queda }: Pago): Array<string | null> {
    return [
      ...[aImporte(efectivo), aImporte(vuelto), aImporte(qr), referencia, aImporte(aFavor)],
      ...[aImporte(debe), aImporte(queda)],
    ];
  }
}
