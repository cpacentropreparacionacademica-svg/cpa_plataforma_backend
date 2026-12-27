import { HttpStatus, Injectable } from '@nestjs/common';
import { RegistroAuditoriaService } from '../../../common/auditoria/registro-auditoria.service';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { celdaCsv } from '../../../common/propiedad/recurso-propio.service';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { parametro } from '../../agenda/agenda.errores';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { RECUPERADO } from '../castigos/castigos.lectura';
import { Db, Fila, nombreDe } from '../cobros.comun';
import { REBAJA_POR_REVISAR } from './deudas.lectura';

const HOY = `${AHORA}::date`;
const MAXIMO_EXPORTAR = 5000;
const TRAMOS: Record<string, string> = {
  de_0_a_30: 'dias <= 30',
  de_31_a_60: 'dias BETWEEN 31 AND 60',
  de_61_a_90: 'dias BETWEEN 61 AND 90',
  mas_de_90: 'dias > 90',
};
const ORDENES: Record<string, string> = {
  deuda: 't.debe DESC',
  antiguedad: 't.desde NULLS LAST, t.debe DESC',
  nombre: `${nombreDe('p')}`,
};
/** `debe`: lo que hay que cobrarle. `saldo`: eso menos lo que tiene a favor. */
const POR_REVISAR = ['por_revisar', 'por_revisar_pagado', 'por_revisar_rebajado'];
const IMPORTES = ['debe', 'saldo', 'a_favor', ...POR_REVISAR, 'castigado', ...Object.keys(TRAMOS)];
/** En la hoja, lo mismo que en la pantalla: la deuda y lo que tiene a favor van aparte, sin restarse. */
const EN_LA_HOJA = IMPORTES.filter((campo) => campo !== 'saldo');
const FILTROS = ['search', 'page', 'limit', 'offset', 'tramo', 'desde_dias', 'tutor', 'castigadas', 'orden'];

/** Con el signo de una deuda: lo que el centro le debe al alumno, resta. Sin lo cobrado que espera el check. */
const SALDO = `CASE WHEN p.entidad_tipo = 'ESTUDIANTE_A_FAVOR' THEN -p.saldo WHEN p.saldo > 0
  THEN p.saldo - contabilidad.fn_apartado_partida(p.id_partida) ELSE p.saldo END`;

/** Alumnos, cada uno con lo que debe por antigüedad. $1 nombre, $2 tutor. */
const BASE = `WITH abiertas AS (
    SELECT p.id_estudiante, ${SALDO} AS saldo, 0::numeric AS usado, p.fecha, ${HOY} - p.fecha AS dias,
           CASE WHEN p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.saldo > 0 THEN contabilidad.fn_apartado_partida(p.id_partida) ELSE 0 END AS apartado,
           CASE WHEN p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.saldo > 0 THEN ${REBAJA_POR_REVISAR('p.id_partida')} ELSE 0 END AS rebajado, 0::numeric AS castigado,
           $2::bigint IS NOT NULL AND p.saldo > 0 AND p.entidad_tipo = 'ESTUDIANTE_CXC' AND EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d
             WHERE d.id_transaccion = p.id_transaccion AND d.id_tutor = $2) AS del_tutor
      FROM contabilidad.partida_abierta p WHERE p.entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR') AND p.saldo <> 0
    -- Saldo a favor que ya se gastó en un cobro sin check.
    UNION ALL SELECT c.id_estudiante, 0, c.saldo_a_favor, NULL, NULL, 0, 0, 0, false FROM contabilidad.cobro_caja c
     WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO') AND c.saldo_a_favor > 0
    UNION ALL SELECT g.id_estudiante, 0, 0, NULL, NULL, 0, 0, g.importe - ${RECUPERADO}, false FROM contabilidad.castigo_deuda g WHERE g.estado = 'APROBADO'),
  tramos AS (
    SELECT a.id_estudiante, SUM(a.saldo + a.usado) AS saldo, COALESCE(SUM(a.saldo) FILTER (WHERE a.saldo > 0), 0) AS debe, MIN(a.fecha) FILTER (WHERE a.saldo > 0) AS desde,
           COALESCE(-SUM(a.saldo) FILTER (WHERE a.saldo < 0), 0) - SUM(a.usado) AS a_favor, SUM(a.apartado) AS por_revisar,
           SUM(a.apartado - a.rebajado) AS por_revisar_pagado, SUM(a.rebajado) AS por_revisar_rebajado, SUM(a.castigado) AS castigado,
           bool_or(a.del_tutor) AS del_tutor, bool_or(a.saldo <> 0 OR a.apartado > 0) AS con_cuenta,
           ${Object.entries(TRAMOS)
             .map(([nombre, si]) => `COALESCE(SUM(a.saldo) FILTER (WHERE a.saldo > 0 AND ${si}), 0) AS ${nombre}`)
             .join(', ')}
      FROM abiertas a JOIN persona.persona alumno ON alumno.id_persona = a.id_estudiante
     WHERE strpos(${sinTildes(nombreDe('alumno'))}, ${sinTildes('$1')}) > 0 GROUP BY a.id_estudiante)`;

/** Lo último que pagó, por donde haya sido, con check o sin él. Usar horas o saldo no es pagar. */
const ULTIMO_PAGO = `(SELECT json_build_object('fecha', x.fecha::text, 'importe', x.importe::numeric(12,2)::text) FROM (
    SELECT c.fecha, c.efectivo + c.qr AS importe, c.fecha_registro::timestamptz AS momento FROM contabilidad.cobro_caja c WHERE c.id_estudiante = t.id_estudiante AND c.estado <> 'ANULADO'
    UNION ALL SELECT r.fecha, r.efectivo + r.qr, r.fecha_registro FROM contabilidad.recibo_cobro r WHERE r.id_estudiante = t.id_estudiante
       AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion z WHERE z.id_transaccion_revertida = r.id_transaccion)
    UNION ALL SELECT d.fecha, l.efectivo + l.qr, d.fecha_registro FROM contabilidad.declaracion_alumno l JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
     WHERE l.id_estudiante = t.id_estudiante AND d.estado <> 'RETIRADA'
    UNION ALL SELECT q.fecha_venta, q.efectivo + q.qr, q.fecha_registro FROM contabilidad.paquete_alumno q WHERE q.id_estudiante = t.id_estudiante
       AND q.estado <> 'ANULADO' AND q.id_cobro IS NULL) x
   WHERE x.importe > 0 ORDER BY x.fecha DESC, x.momento DESC LIMIT 1)`;

const RESPONSABLE = `(SELECT json_build_object('nombre', ${nombreDe('r')}, 'telefono', NULLIF(btrim(r.telefono), ''))
    FROM persona.estudiante_padre e JOIN persona.persona_padre f USING (id_padre) JOIN persona.persona r ON r.id_persona = f.id_persona
   WHERE e.id_estudiante = t.id_estudiante AND lower(COALESCE(e.estado_registro, 'activo')) = 'activo'
   ORDER BY NULLIF(btrim(r.telefono), '') IS NULL, e.id_asociacion LIMIT 1)`;

/** Quién debe, cuánto y desde cuándo. */
@Injectable()
export class QuienDebeLectura {
  constructor(private readonly auditoria: RegistroAuditoriaService) {}

  async listar(db: Db, query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const { base, enTramo, orden, valores } = this.filtros(query);
    const donde = `${base} AND ${enTramo}`;
    // Los tramos se suman enteros: elegir uno no deja en cero a los demás.
    const columnas = IMPORTES.map((uno) => {
      const cuales = uno in TRAMOS ? 'true' : enTramo;
      return `COALESCE(SUM(t.${uno}) FILTER (WHERE ${cuales}), 0)::numeric(14,2)::text AS ${uno}`;
    });
    const [[totales], alumnos] = (await Promise.all([
      db.query(
        `${BASE} SELECT COUNT(*) FILTER (WHERE ${enTramo})::int AS total, ${columnas.join(', ')} FROM tramos t WHERE ${base}`,
        valores,
      ),
      this.filas(db, donde, orden, valores, `LIMIT ${limit} OFFSET ${offset}`),
    ])) as [Fila[], Fila[]];
    const { total, ...sumas } = totales;
    return { total, totales: sumas, alumnos };
  }

  async exportarCsv(db: Db, query: Record<string, unknown>): Promise<string> {
    const { base, enTramo, orden, valores } = this.filtros(query);
    const filas = await this.filas(db, `${base} AND ${enTramo}`, orden, valores, `LIMIT ${MAXIMO_EXPORTAR + 1}`);
    if (filas.length > MAXIMO_EXPORTAR) {
      throw new ErrorNegocio(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `Son más de ${MAXIMO_EXPORTAR} alumnos. Elige un tramo o busca por nombre.`,
        { code: 'DEMASIADOS_REGISTROS' },
      );
    }
    await this.auditoria.evento('EXPORTAR', 'contabilidad.partida_abierta', null, { filas: filas.length });
    const campos = ['alumno', 'telefono', 'responsable', 'telefono_responsable', 'debe_desde', 'dias', ...EN_LA_HOJA];
    const celdas = filas.map((fila) => {
      const pago = fila.ultimo_pago as { fecha: string; importe: string } | null;
      const responsable = fila.responsable as { nombre: string; telefono: string | null } | null;
      return [
        ...[fila.nombre, fila.telefono, responsable?.nombre, responsable?.telefono, fila.mas_antigua, fila.dias],
        ...EN_LA_HOJA.map((campo) => fila[campo]),
        ...[pago?.fecha, pago?.importe],
      ];
    });
    return `\uFEFF${[[...campos, 'ultimo_pago', 'importe_ultimo_pago'], ...celdas]
      .map((una) => una.map(celdaCsv).join(';'))
      .join('\r\n')}\r\n`;
  }

  private async filas(db: Db, donde: string, orden: string, valores: unknown[], resto: string): Promise<Fila[]> {
    return (await db.query(
      `${BASE} SELECT t.id_estudiante::text AS id, ${nombreDe('p')} AS nombre, NULLIF(btrim(p.telefono), '') AS telefono, ${RESPONSABLE} AS responsable,
              t.desde::text, t.desde::text AS mas_antigua, (${HOY} - t.desde) AS dias, ${ULTIMO_PAGO} AS ultimo_pago,
              ${IMPORTES.map((uno) => `t.${uno}::numeric(14,2)::text`).join(', ')}
         FROM tramos t JOIN persona.persona p ON p.id_persona = t.id_estudiante WHERE ${donde} ORDER BY ${orden}, t.id_estudiante ${resto}`,
      valores,
    )) as Fila[];
  }

  private filtros(query: Record<string, unknown>) {
    for (const nombre of Object.keys(query)) {
      if (!FILTROS.includes(nombre)) {
        throw parametro(nombre.slice(0, 40), `El filtro ${nombre.slice(0, 40)} no es válido aquí.`);
      }
    }
    const texto = (nombre: string) => (typeof query[nombre] === 'string' ? (query[nombre] as string).trim() : '');
    const [tramo, dias, tutor, castigadas, orden] = ['tramo', 'desde_dias', 'tutor', 'castigadas', 'orden'].map(texto);
    if (tramo && !(tramo in TRAMOS)) throw parametro('tramo', 'Ese tramo no existe.');
    if (dias && !/^\d{1,5}$/.test(dias)) throw parametro('desde_dias', 'Los días van con números.');
    if (tutor && !/^[1-9]\d{0,17}$/.test(tutor)) throw parametro('tutor', 'Ese tutor no es válido.');
    if (castigadas && !['true', 'false'].includes(castigadas)) throw parametro('castigadas', 'Usa true o false.');
    if (orden && !(orden in ORDENES)) throw parametro('orden', 'Ese orden no existe.');
    const partes = [
      castigadas === 'true' ? 't.castigado > 0' : 't.con_cuenta',
      ...(dias ? [`${HOY} - t.desde >= $3::int`] : ['$3::int IS NULL']),
      ...(tutor ? ['t.del_tutor'] : []),
    ];
    return {
      base: partes.join(' AND '),
      enTramo: tramo ? `t.${tramo} > 0` : 'true',
      orden: ORDENES[orden || 'deuda'],
      valores: [texto('search').slice(0, 80), tutor || null, dias || null],
    };
  }
}
