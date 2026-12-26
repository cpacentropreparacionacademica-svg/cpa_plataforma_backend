import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import * as XLSX from 'xlsx';
import { toImporte } from '../reportes/reportes-query.util';
import { conflicto, Fila, Gestion, leerId } from './gestion.comun';
import { GestionRepository } from './gestion.repository';

interface LineaBalance {
  id_cuenta: string;
  codigo: string;
  nombre: string;
  sub_tipo: string;
  sub_grupo: string | null;
  debe: string;
  haber: string;
  saldo: string;
}

const CON_CUENTA = `SELECT x.id_cuenta::text, c.codigo, c.nombre_cuenta AS nombre, g.sub_tipo::text, g.sub_grupo::text,
         x.debe, x.haber, CASE WHEN g.sub_tipo = 'ACTIVO' THEN x.debe - x.haber ELSE x.haber - x.debe END AS saldo
    FROM lineas x JOIN contabilidad.cuenta c USING (id_cuenta) JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
   ORDER BY c.codigo`;

const GRUPOS = { ACTIVO: 'Activo', PASIVO: 'Pasivo', PATRIMONIO: 'Patrimonio' } as const;

/** Balance de apertura y de cierre: los mismos datos para la pantalla, el PDF y el Excel. */
@Injectable()
export class BalancesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly repositorio: GestionRepository,
  ) {}

  async apertura(idTexto: string) {
    const gestion = await this.repositorio.obtener(this.dataSource.manager, leerId(idTexto, 'id'));
    const data = await this.verApertura(this.dataSource.manager, gestion);
    return { success: true, message: 'Balance de apertura.', data };
  }

  async cierre(idTexto: string) {
    const gestion = await this.repositorio.obtener(this.dataSource.manager, leerId(idTexto, 'id'));
    return {
      success: true,
      message: 'Balance de cierre.',
      data: await this.verCierre(this.dataSource.manager, gestion),
    };
  }

  async verApertura(manager: EntityManager, gestion: Gestion) {
    const asiento = await this.repositorio.apertura(manager, gestion.id_gestion);
    const lineas = asiento ? await this.lineasDe(manager, String(asiento.id_transaccion), 1) : [];
    const [{ fija }] = (await manager.query(
      `SELECT EXISTS (SELECT 1 FROM contabilidad.periodo_contable WHERE estado IN ('CERRADO', 'EN_CIERRE')
                         AND fecha_fin >= $1::date AND fecha_inicio <= $2::date) AS fija`,
      [asiento?.fecha ?? gestion.fecha_inicio, gestion.fecha_fin],
    )) as Array<{ fija: boolean }>;
    const editable = gestion.es_primera && gestion.estado !== 'CERRADA' && !fija;
    const fecha = String(asiento?.fecha ?? gestion.fecha_inicio);
    return { ...this.armar('APERTURA', gestion, fecha, lineas), definitivo: !editable, editable, asiento };
  }

  /** Con la gestión abierta es provisional: cómo quedaría si se cerrara con lo registrado hasta ahora. */
  async verCierre(manager: EntityManager, gestion: Gestion) {
    const [cierre] = (await manager.query(
      `SELECT c.numero, c.ingresos, c.gastos, c.resultado, a.id_transaccion::text, n.numero AS asiento, t.glosa
         FROM contabilidad.cierre_gestion c
         LEFT JOIN contabilidad.asiento_de_gestion a ON a.id_cierre = c.id_cierre AND a.vigente AND a.clase = 'CIERRE_BALANCE'
         LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
         LEFT JOIN contabilidad.transaccion t USING (id_transaccion)
        WHERE c.id_gestion = $1 AND c.estado = 'VIGENTE'`,
      [gestion.id_gestion],
    )) as Fila[];
    const definitivo = Boolean(cierre);
    const lineas = cierre
      ? await this.lineasDe(manager, cierre.id_transaccion as string | null, -1)
      : await this.lineasProvisionales(manager, gestion);
    const { ingresos, gastos } = cierre ?? (await this.resultados(manager, gestion));
    const resultado = {
      ingresos: toImporte(ingresos),
      gastos: toImporte(gastos),
      valor: toImporte(cierre ? cierre.resultado : (Number(ingresos) - Number(gastos)).toFixed(2)),
    };
    const asiento = cierre?.id_transaccion
      ? { id_transaccion: cierre.id_transaccion, numero: cierre.asiento, glosa: cierre.glosa }
      : null;
    return {
      ...this.armar('CIERRE', gestion, gestion.fecha_fin, lineas),
      definitivo,
      editable: false,
      asiento,
      cierre: cierre?.numero ?? null,
      resultado,
    };
  }

  /** Solo lo de la gestión, igual que el estado de resultados. Lo anterior se traslada, pero no es de este año. */
  async resultados(manager: EntityManager, gestion: Gestion): Promise<{ ingresos: string; gastos: string }> {
    const [fila] = (await manager.query(
      `SELECT COALESCE(SUM(haber - debe) FILTER (WHERE sub_tipo = 'INGRESO'), 0)::numeric(18,2)::text AS ingresos,
              COALESCE(SUM(debe - haber) FILTER (WHERE sub_tipo <> 'INGRESO'), 0)::numeric(18,2)::text AS gastos
         FROM contabilidad.v_movimiento_libro
        WHERE tipo_reporte = 'RESULTADOS' AND fecha_transaccion BETWEEN $1::date AND $2::date
          AND clase IS DISTINCT FROM 'CIERRE_RESULTADOS'`,
      [gestion.fecha_inicio, gestion.fecha_fin],
    )) as Array<{ ingresos: string; gastos: string }>;
    return fila;
  }

  async exportar(idTexto: string, tipo: 'apertura' | 'cierre'): Promise<{ archivo: Buffer; nombre: string }> {
    const { data } = tipo === 'apertura' ? await this.apertura(idTexto) : await this.cierre(idTexto);
    const estado = data.definitivo ? '' : ' (provisional)';
    const filas: unknown[][] = [
      [`Balance de ${tipo}${estado}`],
      [`Gestión ${data.gestion.codigo}`, `Al ${data.fecha.split('-').reverse().join('/')}`],
      [`Asiento ${data.asiento?.numero ?? 'sin registrar'}`, 'Expresado en bolivianos'],
      [],
      ['Código', 'Cuenta', 'Debe', 'Haber', 'Saldo'],
    ];
    for (const [clave, titulo] of Object.entries(GRUPOS)) {
      const grupo = data[clave.toLowerCase() as 'activo' | 'pasivo' | 'patrimonio'];
      filas.push([titulo]);
      for (const linea of grupo.lineas) {
        filas.push([linea.codigo, linea.nombre, Number(linea.debe), Number(linea.haber), Number(linea.saldo)]);
      }
      filas.push([null, `Total ${titulo.toLowerCase()}`, null, null, Number(grupo.total)], []);
    }
    filas.push([null, 'Sumas iguales', Number(data.total_debe), Number(data.total_haber)]);

    const hoja = XLSX.utils.aoa_to_sheet(filas);
    hoja['!cols'] = [{ wch: 14 }, { wch: 48 }, { wch: 16 }, { wch: 16 }, { wch: 16 }];
    for (const [celda, valor] of Object.entries(hoja)) {
      if (/^[C-E]\d+$/.test(celda) && valor.t === 'n') valor.z = '#,##0.00';
    }
    const libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hoja, 'Balance');
    return {
      archivo: XLSX.write(libro, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer,
      nombre: `balance-de-${tipo}-${data.gestion.codigo}.xlsx`,
    };
  }

  private async lineasDe(manager: EntityManager, idTransaccion: string | null, signo: 1 | -1): Promise<LineaBalance[]> {
    if (!idTransaccion) return [];
    const [debe, haber] = signo === 1 ? ['m.debe', 'm.haber'] : ['m.haber', 'm.debe'];
    return (await manager.query(
      `WITH lineas AS (SELECT m.id_cuenta, SUM(${debe}) AS debe, SUM(${haber}) AS haber
                         FROM contabilidad.transaccion_movimiento_cuenta m WHERE m.id_transaccion = $1 GROUP BY 1)
       ${CON_CUENTA}`,
      [idTransaccion],
    )) as LineaBalance[];
  }

  private async lineasProvisionales(manager: EntityManager, gestion: Gestion): Promise<LineaBalance[]> {
    const cuentas = await this.repositorio.cuentasDeResultado(manager);
    if (!cuentas.gestion || !cuentas.acumulado) {
      throw conflicto(
        'CUENTAS_DE_RESULTADO',
        'Elige las cuentas de resultado en «Cuentas operativas» para ver el balance.',
      );
    }
    return (await manager.query(
      `WITH lineas AS (SELECT id_cuenta, debe, haber FROM contabilidad.fn_lineas_de_cierre($1, $2, $3) WHERE clase = 'APERTURA')
       ${CON_CUENTA}`,
      [gestion.id_gestion, cuentas.gestion, cuentas.acumulado],
    )) as LineaBalance[];
  }

  private armar(tipo: 'APERTURA' | 'CIERRE', gestion: Gestion, fecha: string, filas: LineaBalance[]) {
    const lineas = filas.map((fila) => ({
      ...fila,
      debe: toImporte(fila.debe),
      haber: toImporte(fila.haber),
      saldo: toImporte(fila.saldo),
    }));
    const sumar = (campo: 'debe' | 'haber' | 'saldo', lista: LineaBalance[]) =>
      toImporte(lista.reduce((total, linea) => total + Math.round(Number(linea[campo]) * 100), 0) / 100);
    const grupo = (subTipo: string) => {
      const propias = lineas.filter((linea) => linea.sub_tipo === subTipo);
      return { lineas: propias, total: sumar('saldo', propias) };
    };
    const [total_debe, total_haber] = [sumar('debe', lineas), sumar('haber', lineas)];
    return {
      tipo,
      gestion: { id: gestion.id_gestion, codigo: String(gestion.anio) },
      fecha,
      activo: grupo('ACTIVO'),
      pasivo: grupo('PASIVO'),
      patrimonio: grupo('PATRIMONIO'),
      total_debe,
      total_haber,
      cuadra: total_debe === total_haber,
    };
  }
}
