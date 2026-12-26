import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { toImporte } from '../reportes/reportes-query.util';
import { BalancesService } from './balances.service';
import { ControlService } from './control.service';
import { ASIENTOS_DE_CIERRE, ClaseAsiento, Gestion, leerId, Linea, yaCerrada } from './gestion.comun';
import { GestionRepository } from './gestion.repository';
import { GestionesService } from './gestiones.service';

export interface AsientoPrevisto {
  clase: ClaseAsiento;
  titulo: string;
  fecha: string;
  lineas: Array<Linea & { codigo: string; nombre: string }>;
  total: string;
}
export interface Calculo {
  huella: string;
  asientos: AsientoPrevisto[];
  /** Positivo: utilidad. */
  trasladado: string;
}
/** Calcula el paquete de cierre. La vista previa y el cierre salen de aquí: no pueden diferir. */
@Injectable()
export class CalculoCierreService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly repositorio: GestionRepository,
    private readonly gestiones: GestionesService,
    private readonly control: ControlService,
    private readonly balances: BalancesService,
  ) {}

  /** Una sola fotografía de los datos y sin permiso para escribir. */
  async previa(idTexto: string) {
    const id = leerId(idTexto, 'id');
    const data = await this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      await manager.query('SET TRANSACTION READ ONLY');
      const gestion = await this.repositorio.obtener(manager, id);
      if (gestion.estado === 'CERRADA') throw yaCerrada(gestion);
      const [ultimo] = (await this.repositorio.meses(manager, gestion)).slice(-1);
      const { ingresos, gastos } = await this.balances.resultados(manager, gestion);
      const calculo = await this.calcular(manager, gestion);
      const valor = Math.round(Number(ingresos) * 100) - Math.round(Number(gastos) * 100);
      const trasladado = calculo?.trasladado ?? '0.00';
      return {
        gestion: await this.gestiones.ver(manager, id),
        siguiente: await this.siguiente(manager, gestion),
        resultado: {
          ingresos,
          gastos,
          valor: toImporte(valor / 100),
          tipo: tipoDe(valor),
          saldo_previo: toImporte((Math.round(Number(trasladado) * 100) - valor) / 100),
          a_trasladar: trasladado,
        },
        asientos: calculo?.asientos ?? [],
        ultimo_mes: ultimo ? { codigo: ultimo.codigo, estado: ultimo.estado } : null,
        control: await this.control.revisar(manager, gestion),
        huella: calculo?.huella ?? null,
      };
    });
    return { success: true, message: 'Vista previa del cierre. No se guardó nada.', data };
  }

  async calcular(manager: EntityManager, gestion: Gestion): Promise<Calculo | null> {
    const cuentas = await this.repositorio.cuentasDeResultado(manager);
    if (!cuentas.gestion || !cuentas.acumulado) return null;
    const parametros = [gestion.id_gestion, cuentas.gestion, cuentas.acumulado];
    const [{ huella }] = (await manager.query(
      `SELECT contabilidad.fn_huella_de_cierre($1, $2, $3) AS huella`,
      parametros,
    )) as Array<{
      huella: string;
    }>;
    const filas = (await manager.query(
      `SELECT l.clase, l.fecha::text, l.id_cuenta::text, l.debe::numeric(18,2)::text, l.haber::numeric(18,2)::text, c.codigo, c.nombre_cuenta AS nombre
         FROM contabilidad.fn_lineas_de_cierre($1, $2, $3) l JOIN contabilidad.cuenta c USING (id_cuenta) ORDER BY l.orden, c.codigo, l.debe DESC`,
      parametros,
    )) as Array<Linea & { clase: ClaseAsiento; fecha: string; codigo: string; nombre: string }>;

    const asientos: AsientoPrevisto[] = [];
    for (const { clase, fecha, ...linea } of filas) {
      if (asientos[asientos.length - 1]?.clase !== clase) {
        asientos.push({ clase, titulo: ASIENTOS_DE_CIERRE[clase].titulo, fecha, lineas: [], total: '0.00' });
      }
      asientos[asientos.length - 1].lineas.push(linea);
    }
    for (const asiento of asientos) {
      asiento.total = toImporte(
        asiento.lineas.reduce((suma, linea) => suma + Math.round(Number(linea.debe) * 100), 0) / 100,
      );
    }
    // Cargar la cuenta de resultado es vaciar una utilidad; abonarla, una pérdida.
    const traslado = filas.find((fila) => fila.clase === 'TRASLADO' && fila.id_cuenta === cuentas.gestion);
    const trasladado = !traslado ? '0.00' : Number(traslado.debe) > 0 ? traslado.debe : `-${traslado.haber}`;
    return { huella, asientos, trasladado };
  }

  async siguiente(manager: EntityManager, gestion: Gestion) {
    const [fila] = (await manager.query(
      `SELECT g.id_gestion::text AS id, COALESCE(g.anio, EXTRACT(year FROM d.fin))::text AS codigo,
              COALESCE(g.fecha_inicio, d.inicio)::text AS fecha_inicio, COALESCE(g.fecha_fin, d.fin)::text AS fecha_fin, g.id_gestion IS NOT NULL AS existe
         FROM (SELECT $1::date + 1 AS inicio, ($1::date + interval '1 day' + interval '1 year' - interval '1 day')::date AS fin) d
         LEFT JOIN contabilidad.gestion_contable g ON g.fecha_inicio = d.inicio`,
      [gestion.fecha_fin],
    )) as Array<{ id: string | null; codigo: string; fecha_inicio: string; fecha_fin: string; existe: boolean }>;
    return fila;
  }
}

const tipoDe = (valor: number) => (valor > 0 ? 'UTILIDAD' : valor < 0 ? 'PERDIDA' : 'SIN_RESULTADO');
