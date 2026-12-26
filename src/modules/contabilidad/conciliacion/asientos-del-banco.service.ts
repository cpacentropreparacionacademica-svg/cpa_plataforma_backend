import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { conIndice } from '../../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { exigirFechaContable } from '../../../common/utils/fecha-negocio.util';
import { AsientoService } from '../asiento/asiento.service';
import { exigirSolicitud, Fila, invalido, leerId, noCumple } from '../gestion/gestion.comun';
import { aprenderConcepto } from './aprendizaje';
import { aTexto, CENTIMOS, CuentaBancaria, leerCuenta, leerIds, leerLista } from './conciliacion.comun';
import { EmparejamientosRepository } from './emparejamientos.repository';
import { limpiar } from './texto';

export const CLASES: Record<string, string> = {
  COMISION: 'Comisión del banco',
  ITF: 'Impuesto a las transacciones (ITF)',
  TRASPASO: 'Traspaso entre cuentas',
  INTERES: 'Intereses del banco',
  OTRO: 'Movimiento del banco',
};

interface Pedido {
  banco: string[];
  libro: string[];
  clase: string;
  id_cuenta: string;
  glosa: string;
  fecha: string | null;
  recordar: boolean;
}
interface DelBanco {
  id: string;
  fecha: string;
  importe: number;
  referencia: string | null;
  detalle: string | null;
}

/**
 * Registra en el libro lo que solo está en el banco: comisiones, impuestos, depósitos sin identificar.
 * Siempre lo confirma una persona. Si se elige además algo del libro, se asienta solo la diferencia.
 */
@Injectable()
export class AsientosDelBancoService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asientos: AsientoService,
    private readonly repository: EmparejamientosRepository,
  ) {}

  async registrar(idCuenta: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const pedidos = leerLista(body?.asientos, 'asientos', 200).map((fila, index) => this.leer(fila, index));
    const ids = pedidos.flatMap(({ banco }) => banco);
    if (new Set(ids).size !== ids.length) throw invalido('banco', 'Un movimiento del banco está en dos asientos.');
    return this.idempotencia.ejecutar('conciliacion.asientos', solicitud, { idCuenta, pedidos }, async (manager) => {
      const cuenta = await leerCuenta(manager, idCuenta, true);
      const creados: string[] = [];
      for (const [index, pedido] of pedidos.entries()) {
        try {
          creados.push(await this.asentar(manager, cuenta, pedido, usuario));
        } catch (error) {
          throw conIndice(toHttpDatabaseException(error) ?? error, index);
        }
      }
      const message = creados.length === 1 ? 'Se registró 1 asiento.' : `Se registraron ${creados.length} asientos.`;
      return { success: true, message, data: { id_transacciones: creados } };
    });
  }

  private async asentar(
    manager: EntityManager,
    cuenta: CuentaBancaria,
    pedido: Pedido,
    usuario: string,
  ): Promise<string> {
    const principal = cuenta.principal as string;
    const lineas = (await manager.query(
      `SELECT id_movimiento_banco::text AS id, fecha::text, ${CENTIMOS('importe')} AS importe, referencia, detalle
         FROM contabilidad.movimiento_banco WHERE id_cuenta_bancaria = $1 AND vigente AND id_movimiento_banco = ANY ($2::bigint[])
        ORDER BY fecha DESC, id_movimiento_banco DESC`,
      [cuenta.id, pedido.banco],
    )) as DelBanco[];
    if (lineas.length !== pedido.banco.length)
      throw invalido('banco', 'Uno de los movimientos no es de esta cuenta bancaria.');
    const [{ libro, propia }] = (await manager.query(
      `SELECT COALESCE((SELECT ${CENTIMOS('SUM(debe - haber)')} FROM contabilidad.transaccion_movimiento_cuenta
                         WHERE id_movimiento = ANY ($2::bigint[])), 0) AS libro,
              EXISTS (SELECT 1 FROM contabilidad.cuenta_bancaria_libro WHERE id_cuenta_bancaria = $1 AND id_cuenta = $3) AS propia`,
      [cuenta.id, pedido.libro, pedido.id_cuenta],
    )) as Array<{ libro: number; propia: boolean }>;
    if (propia)
      throw noCumple(
        'id_cuenta',
        'Elige la otra cuenta del asiento: esa es la de este mismo banco.',
        'CUENTA_DEL_BANCO',
      );
    const diferencia = lineas.reduce((suma, { importe }) => suma + importe, 0) - libro;
    if (diferencia === 0)
      throw noCumple('libro', 'Suman lo mismo: no hace falta un asiento, solo emparejarlos.', 'SIN_DIFERENCIA');

    const importe = Number(aTexto(Math.abs(diferencia)));
    const [debe, haber] = diferencia > 0 ? [principal, pedido.id_cuenta] : [pedido.id_cuenta, principal];
    const fecha = pedido.fecha ?? lineas[0].fecha;
    const referencia = lineas.length === 1 && lineas[0].referencia ? `, referencia ${lineas[0].referencia}` : '';
    const { transaccion, movimientos } = await this.asientos.crear(
      manager,
      {
        tipo_transaccion: 'GENERAL',
        sub_tipo_transaccion: 'CONCILIACION_BANCARIA',
        fecha_transaccion: fecha,
        glosa: (pedido.glosa || `${CLASES[pedido.clase]}${referencia}`).slice(0, 300),
      },
      [
        { id_cuenta: Number(debe), debe: importe, haber: 0 },
        { id_cuenta: Number(haber), debe: 0, haber: importe },
      ],
      usuario,
    );
    const propio = movimientos.find((movimiento) => String(movimiento.id_cuenta) === principal);
    await this.repository.crear(
      manager,
      cuenta.id,
      [
        {
          banco: pedido.banco,
          libro: [...pedido.libro, String(propio?.id_movimiento)],
          origen: 'ASIENTO',
          puntaje: null,
          razones: [`Registrado desde el extracto: ${CLASES[pedido.clase]}`],
        },
      ],
      usuario,
    );
    if (pedido.recordar && !pedido.libro.length) {
      await aprenderConcepto(manager, lineas[0].detalle, pedido.clase, pedido.id_cuenta, usuario);
    }
    return String(transaccion.id_transaccion);
  }

  private leer(fila: Fila, index: number): Pedido {
    const banco = leerIds(fila.banco, 'banco');
    if (!banco.length) throw invalido('banco', 'Elige el movimiento del banco.', 'DATO_OBLIGATORIO', index);
    const clase = String(fila.clase ?? 'OTRO').toUpperCase();
    if (!CLASES[clase])
      throw invalido('clase', `Elige una de estas: ${Object.keys(CLASES).join(', ')}.`, undefined, index);
    return {
      banco,
      libro: leerIds(fila.libro, 'libro'),
      clase,
      id_cuenta: leerId(fila.id_cuenta, 'id_cuenta'),
      glosa: limpiar(fila.glosa, 300),
      fecha: fila.fecha ? exigirFechaContable(fila.fecha, 'fecha') : null,
      recordar: fila.recordar !== false,
    };
  }
}
