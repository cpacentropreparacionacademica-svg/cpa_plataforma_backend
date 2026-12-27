import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { parametro } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { soloFiltros } from '../caja/cobro.lectura';
import { hoyDe, instante } from '../cobros.comun';
import { DeudasLectura } from '../deudas/deudas.lectura';
import { responsableDe } from '../deudas/responsable';

const suma = (filas: Array<Record<'cargo' | 'abono', string>>, campo: 'cargo' | 'abono') =>
  aImporte(filas.reduce((total, fila) => total + aCentavos(fila[campo]), 0));

/** La hoja que se le entrega a la familia: de cuánto venía, qué pasó entre dos fechas y qué debe hoy. */
@Injectable()
export class EstadoDeCuentaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly deudas: DeudasLectura,
  ) {}

  de(id: string, query: Record<string, unknown>) {
    soloFiltros(query, ['desde', 'hasta']);
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const hoy = await hoyDe(manager);
      const desde = query.desde ? exigirFecha(query.desde, 'desde') : null;
      const hasta = query.hasta ? exigirFecha(query.hasta, 'hasta') : hoy;
      if (desde && desde > hasta) throw parametro('desde', 'La primera fecha va antes que la última.');
      const cuenta = await this.deudas.estadoDeCuenta(manager, id);
      const [{ emitido_en }] = (await manager.query(`SELECT ${instante('now()')} AS emitido_en`)) as Array<{
        emitido_en: string;
      }>;
      // El saldo de cada movimiento ya viene acumulado desde el primero, en este mismo orden.
      const antes = desde ? cuenta.movimientos.filter(({ fecha }) => fecha < desde) : [];
      const movimientos = cuenta.movimientos.filter(({ fecha }) => (!desde || fecha >= desde) && fecha <= hasta);
      const saldo_anterior = antes.at(-1)?.saldo ?? '0.00';
      return {
        ...{ alumno: cuenta.alumno, responsable: await responsableDe(manager, id), emitido_en, hoy, desde, hasta },
        ...{ saldo_anterior, movimientos, cargos: suma(movimientos, 'cargo'), abonos: suma(movimientos, 'abono') },
        saldo_final: movimientos.at(-1)?.saldo ?? saldo_anterior,
        /** Lo que debe hoy, sin importar las fechas elegidas. Lo que espera el check va aparte. */
        debe: aImporte(
          cuenta.pendientes.reduce((total, { saldo }) => total + (saldo.startsWith('-') ? 0 : aCentavos(saldo)), 0),
        ),
        pendientes: cuenta.pendientes,
        ...{ por_revisar: cuenta.por_revisar, saldo_a_favor: cuenta.saldo_a_favor },
        ...{ debe_por_revisar: cuenta.debe_por_revisar, deudas_por_revisar: cuenta.deudas_por_revisar },
      };
    });
  }
}
