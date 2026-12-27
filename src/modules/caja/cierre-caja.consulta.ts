export const hora = (columna: string) => `to_char(${columna}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
export const nombre = (alias: string) => `NULLIF(CONCAT_WS(' ', ${alias}.nombres, ${alias}.apellidos), '')`;

/** Un cierre con lo que pasó después de hacerlo. `pos` sale siempre de los movimientos: nadie lo anota. */
export const DESDE_CIERRE = `contabilidad.cierre_caja c
    JOIN persona.persona ca ON ca.id_persona = c.id_cajero
    JOIN infraestructura.tienda ti ON ti.id_tienda = c.id_tienda
    LEFT JOIN persona.persona re ON re.id_persona = c.revisado_por
    LEFT JOIN persona.persona ab ON ab.id_persona = c.reabierto_por
    LEFT JOIN persona.persona ce ON ce.id_persona = c.cerrado_por
    CROSS JOIN LATERAL (
      SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(m.efectivo), 0)::numeric(14,2) AS efectivo,
             COALESCE(SUM(m.qr), 0)::numeric(14,2) AS qr
        FROM contabilidad.v_movimiento_caja m
       WHERE m.cajero = c.id_cajero AND m.id_tienda = c.id_tienda AND m.fecha = c.fecha
         AND m.id_cierre = c.id_cierre AND m.posterior) pos`;

export const REQUIERE_REVISION = `(c.estado = 'CERRADO' OR (c.estado = 'REVISADO' AND pos.cantidad <> c.posteriores_revisados))`;

/** Ya no puede entrar a cerrar su caja. */
export const DE_BAJA = (persona: string) => `NOT EXISTS (SELECT 1 FROM persona.persona_usuario pu
   WHERE pu.id_persona = ${persona} AND lower(COALESCE(pu.estado_registro, 'activo')) = 'activo')`;

/** Efectivo con que se pagó una compra o una deuda, y el que volvió al anularla. */
const SALIDAS = `('SALIDA', 'DEVOLUCION')`;

/** Lo que suma una caja. El alias de `v_movimiento_caja` es `m`. */
export const TOTALES = `COUNT(*) FILTER (WHERE m.tipo = 'COBRO')::int AS ventas,
  COUNT(*) FILTER (WHERE m.tipo = 'ANULACION')::int AS anulaciones,
  COUNT(*) FILTER (WHERE m.tipo IN ${SALIDAS})::int AS salidas,
  COALESCE(SUM(m.efectivo) FILTER (WHERE m.tipo IN ${SALIDAS}), 0)::numeric(14,2) AS efectivo_salidas,
  COALESCE(SUM(m.efectivo), 0)::numeric(14,2) AS efectivo, COALESCE(SUM(m.qr), 0)::numeric(14,2) AS qr`;

export const COLUMNAS_CIERRE: Record<string, string> = {
  id_cierre: 'c.id_cierre',
  numero: 'c.numero',
  fecha: 'c.fecha::text',
  id_tienda: 'c.id_tienda',
  tienda: 'ti.nombre',
  estado: 'c.estado',
  ventas: 'c.ventas',
  anulaciones: 'c.anulaciones',
  fondo_cambio: 'c.fondo_cambio',
  efectivo_cobrado: 'c.efectivo_cobrado',
  // Ya está restado de `efectivo_cobrado`: se muestra para que el cajero entienda la cuenta.
  efectivo_salidas: `(SELECT COALESCE(SUM(d.efectivo), 0)::numeric(14,2) FROM contabilidad.cierre_caja_movimiento d
     WHERE d.id_cierre = c.id_cierre AND d.tipo IN ${SALIDAS})`,
  efectivo_esperado: 'c.efectivo_esperado',
  qr_esperado: 'c.qr_esperado',
  efectivo_contado: 'c.efectivo_contado',
  diferencia: 'c.diferencia',
  motivo_diferencia: 'c.motivo_diferencia',
  cerrado: hora('c.cerrado_en'),
  /** Solo si no la cerró su cajero. */
  cerrado_por: nombre('ce'),
  motivo_cierre_ajeno: 'c.motivo_cierre_ajeno',
  revisado: hora('c.revisado_en'),
  revisado_por: nombre('re'),
  nota_revision: 'c.nota_revision',
  reabierto: hora('c.reabierto_en'),
  reabierto_por: nombre('ab'),
  motivo_reapertura: 'c.motivo_reapertura',
  posteriores: 'pos.cantidad',
  posteriores_efectivo: 'pos.efectivo',
  posteriores_qr: 'pos.qr',
  requiere_revision: REQUIERE_REVISION,
};

/** Lo mismo, y de quién es: solo para quien ve las cajas de todos. */
export const COLUMNAS_CIERRE_DE_TODOS: Record<string, string> = {
  ...COLUMNAS_CIERRE,
  id_cajero: 'c.id_cajero',
  cajero: nombre('ca'),
};

export const seleccionar = (columnas: Record<string, string>): string =>
  Object.entries(columnas)
    .map(([alias, sql]) => `${sql} AS ${alias}`)
    .join(', ');
