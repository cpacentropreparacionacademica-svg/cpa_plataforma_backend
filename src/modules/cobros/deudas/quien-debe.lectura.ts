import { Injectable } from '@nestjs/common';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { parametro } from '../../agenda/agenda.errores';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { RECUPERADO } from '../castigos/castigos.lectura';
import { LLAMAR, PROMESA, SEGUIMIENTO } from '../cobranza/gestiones.sql';
import { Db, Fila, nombreDe } from '../cobros.comun';
import { DE_COBRO, DESDE, REBAJA_POR_REVISAR } from './deudas.lectura';
import { enLibros } from './en-libros';
import { RESPONSABLE } from './responsable';

const HOY = `${AHORA}::date`;
export const TRAMOS: Record<string, string> = {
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
/** `debe`: lo que hay que cobrarle. `saldo`: eso menos lo que tiene a favor. `debe_por_revisar` no está en ninguno. */
const POR_REVISAR = ['por_revisar', 'por_revisar_pagado', 'por_revisar_rebajado', 'debe_por_revisar'];
const IMPORTES = ['debe', 'saldo', 'a_favor', ...POR_REVISAR, 'castigado', ...Object.keys(TRAMOS)];
const FILTROS = ['search', 'page', 'limit', 'offset', 'tramo', 'desde_dias', 'tutor', 'castigadas', 'orden', 'llamar'];

/** Con el signo de una deuda: lo que el centro le debe al alumno, resta. Sin lo cobrado que espera el check. */
const SALDO = `CASE WHEN p.entidad_tipo = 'ESTUDIANTE_A_FAVOR' THEN -p.saldo WHEN p.saldo > 0
  THEN p.saldo - contabilidad.fn_apartado_partida(p.id_partida) ELSE p.saldo END`;

/** Alumnos, cada uno con lo que debe por antigüedad. $1 nombre, $2 tutor. */
const BASE = `WITH abiertas AS (
    SELECT p.id_estudiante, ${SALDO} AS saldo, 0::numeric AS usado, ${DESDE} AS fecha, ${HOY} - ${DESDE} AS dias,
           CASE WHEN p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.saldo > 0 THEN contabilidad.fn_apartado_partida(p.id_partida) ELSE 0 END AS apartado,
           CASE WHEN p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.saldo > 0 THEN ${REBAJA_POR_REVISAR('p.id_partida')} ELSE 0 END AS rebajado, 0::numeric AS castigado, 0::numeric AS debe_por_revisar,
           $2::bigint IS NOT NULL AND p.saldo > 0 AND p.entidad_tipo = 'ESTUDIANTE_CXC' AND EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d
             WHERE d.id_transaccion = p.id_transaccion AND d.id_tutor = $2) AS del_tutor
      FROM contabilidad.partida_abierta p ${DE_COBRO} WHERE p.entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR') AND p.saldo <> 0
    -- Saldo a favor que ya se gastó en un cobro sin check.
    UNION ALL SELECT c.id_estudiante, 0, c.saldo_a_favor, NULL, NULL, 0, 0, 0, 0, false FROM contabilidad.cobro_caja c
     WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO') AND c.saldo_a_favor > 0
    UNION ALL SELECT g.id_estudiante, 0, 0, NULL, NULL, 0, 0, g.importe - ${RECUPERADO}, 0, false FROM contabilidad.castigo_deuda g WHERE g.estado = 'APROBADO'
    -- Lo que quedó debiendo en un cobro sin check: no está en los libros, así que no entra en el saldo ni en los tramos.
    UNION ALL SELECT d.id_estudiante, 0, 0, NULL, NULL, 0, 0, 0, d.debe, false FROM contabilidad.v_deuda_por_revisar d),
  tramos AS (
    SELECT a.id_estudiante, SUM(a.saldo + a.usado) AS saldo, COALESCE(SUM(a.saldo) FILTER (WHERE a.saldo > 0), 0) AS debe, MIN(a.fecha) FILTER (WHERE a.saldo > 0) AS desde,
           COALESCE(-SUM(a.saldo) FILTER (WHERE a.saldo < 0), 0) - SUM(a.usado) AS a_favor, SUM(a.apartado) AS por_revisar,
           SUM(a.apartado - a.rebajado) AS por_revisar_pagado, SUM(a.rebajado) AS por_revisar_rebajado, SUM(a.castigado) AS castigado, SUM(a.debe_por_revisar) AS debe_por_revisar,
           bool_or(a.del_tutor) AS del_tutor, bool_or(a.saldo <> 0 OR a.apartado > 0 OR a.debe_por_revisar > 0) AS con_cuenta,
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

/** Quién debe, cuánto y desde cuándo. */
@Injectable()
export class QuienDebeLectura {
  async listar(db: Db, query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const { base, enTramo, orden, valores } = this.filtros(query);
    const donde = `${base} AND ${enTramo}`;
    // Con un tramo elegido, `totales` es de los alumnos de ese tramo y `totales_sin_tramo`, de todos. Los importes de
    // cada tramo van enteros en los dos: elegir uno no deja en cero a los demás.
    const columnas = IMPORTES.map((uno) => {
      const cuales = uno in TRAMOS ? 'true' : enTramo;
      return `COALESCE(SUM(t.${uno}) FILTER (WHERE ${cuales}), 0)::numeric(14,2)::text AS ${uno}, COALESCE(SUM(t.${uno}), 0)::numeric(14,2)::text AS todos_${uno}`;
    });
    const [[totales], alumnos, libros] = (await Promise.all([
      db.query(
        `${BASE} SELECT COUNT(*) FILTER (WHERE ${enTramo})::int AS total, COUNT(*) FILTER (WHERE ${enTramo} AND ${LLAMAR})::int AS por_llamar, COUNT(*)::int AS todos_total,
                COUNT(*) FILTER (WHERE ${LLAMAR})::int AS todos_por_llamar, ${columnas.join(', ')} FROM tramos t ${SEGUIMIENTO} WHERE ${base}`,
        valores,
      ),
      this.filas(db, donde, orden, valores, `LIMIT ${limit} OFFSET ${offset}`),
      enLibros(db),
    ])) as [Fila[], Fila[], Fila];
    const { total, ...sumas } = totales;
    const de = (sinTramo: boolean) =>
      Object.fromEntries(
        Object.entries(sumas)
          .filter(([campo]) => campo.startsWith('todos_') === sinTramo)
          .map(([campo, valor]) => [campo.replace(/^todos_/, ''), valor]),
      );
    return { total, totales: de(false), totales_sin_tramo: de(true), libros, alumnos };
  }

  async filas(db: Db, donde: string, orden: string, valores: unknown[], resto: string): Promise<Fila[]> {
    return (await db.query(
      `${BASE} SELECT t.id_estudiante::text AS id, ${nombreDe('p')} AS nombre, NULLIF(btrim(p.telefono), '') AS telefono, ${RESPONSABLE('t.id_estudiante')} AS responsable,
              t.desde::text, t.desde::text AS mas_antigua, (${HOY} - t.desde) AS dias, ${ULTIMO_PAGO} AS ultimo_pago,
              u.gestion AS ultima_gestion, ${PROMESA('v')} AS promesa, ${LLAMAR} AS llamar,
              ${IMPORTES.map((uno) => `t.${uno}::numeric(14,2)::text`).join(', ')}
         FROM tramos t JOIN persona.persona p ON p.id_persona = t.id_estudiante ${SEGUIMIENTO} WHERE ${donde} ORDER BY ${orden}, t.id_estudiante ${resto}`,
      valores,
    )) as Fila[];
  }

  filtros(query: Record<string, unknown>) {
    for (const nombre of Object.keys(query)) {
      if (!FILTROS.includes(nombre)) {
        throw parametro(nombre.slice(0, 40), `El filtro ${nombre.slice(0, 40)} no es válido aquí.`);
      }
    }
    const texto = (nombre: string) => (typeof query[nombre] === 'string' ? (query[nombre] as string).trim() : '');
    const [tramo, dias, tutor, castigadas, orden, llamar] = FILTROS.slice(FILTROS.indexOf('tramo')).map(texto);
    if (tramo && !(tramo in TRAMOS)) throw parametro('tramo', 'Ese tramo no existe.');
    if (dias && !/^\d{1,5}$/.test(dias)) throw parametro('desde_dias', 'Los días van con números.');
    if (tutor && !/^[1-9]\d{0,17}$/.test(tutor)) throw parametro('tutor', 'Ese tutor no es válido.');
    if (castigadas && !['true', 'false'].includes(castigadas)) throw parametro('castigadas', 'Usa true o false.');
    if (orden && !(orden in ORDENES)) throw parametro('orden', 'Ese orden no existe.');
    if (llamar && llamar !== 'hoy') throw parametro('llamar', 'Usa llamar=hoy.');
    const partes = [
      castigadas === 'true' ? 't.castigado > 0' : 't.con_cuenta',
      ...(dias ? [`${HOY} - t.desde >= $3::int`] : ['$3::int IS NULL']),
      ...(tutor ? ['t.del_tutor'] : []),
      ...(llamar ? [LLAMAR] : []),
    ];
    return {
      base: partes.join(' AND '),
      enTramo: tramo ? `t.${tramo} > 0` : 'true',
      orden: ORDENES[orden || 'deuda'],
      valores: [texto('search').slice(0, 80), tutor || null, dias || null],
    };
  }
}
