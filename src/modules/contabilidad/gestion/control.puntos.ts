/**
 * Lo que el sistema comprueba antes de cerrar una gestión.
 *
 * Cada consulta recibe `$1` = primer día y `$2` = último día, y devuelve una fila con `cantidad`,
 * `importe` (opcional) y `ejemplos` (opcional, hasta 5 textos). Cantidad 0 = todo bien.
 */
export interface PuntoAutomatico {
  codigo: string;
  titulo: string;
  nivel: 'BLOQUEA' | 'ADVIERTE';
  /** Qué hacer cuando hay pendientes. */
  mensaje: string;
  sql: string;
  /** Tablas o vistas que tienen que existir. Las de citas y cobros pueden no estar todavía. */
  requiere?: string[];
}

const EJEMPLOS = (texto: string, orden: string) => `(ARRAY_AGG(${texto} ORDER BY ${orden}))[1:5] AS ejemplos`;
/** El número con el que se busca el asiento; su llave, solo si todavía no tiene número. */
const NUMERO = (llave: string) =>
  `COALESCE((SELECT n.numero FROM contabilidad.asiento_numero n WHERE n.id_transaccion = ${llave}), ${llave}::text)`;
const ACTIVA = (alias: string) => `lower(COALESCE(${alias}.estado_registro, 'activo')) = 'activo'`;

export const PUNTOS: readonly PuntoAutomatico[] = [
  {
    codigo: 'GESTION_ANTERIOR_ABIERTA',
    titulo: 'Gestión anterior cerrada',
    nivel: 'BLOQUEA',
    mensaje: 'Primero hay que cerrar la gestión anterior.',
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS('anio::text', 'anio')}
            FROM contabilidad.gestion_contable WHERE fecha_fin < $1::date AND estado <> 'CERRADA' AND $2::date IS NOT NULL`,
  },
  {
    codigo: 'MESES_ABIERTOS',
    titulo: 'Meses cerrados',
    nivel: 'BLOQUEA',
    mensaje: 'Cierra estos meses en orden. El último puede quedar abierto: lo cierra la gestión.',
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS('codigo', 'fecha_inicio')} FROM contabilidad.periodo_contable p
           WHERE fecha_inicio >= $1::date AND fecha_fin < $2::date AND estado <> 'CERRADO' AND ${ACTIVA('p')}`,
  },
  {
    codigo: 'ASIENTOS_DESCUADRADOS',
    titulo: 'Asientos completos y cuadrados',
    nivel: 'BLOQUEA',
    mensaje: 'Hay asientos descuadrados o sin líneas. Corrígelos antes de cerrar.',
    sql: `SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(ABS(d.diferencia)), 0) AS importe, ${EJEMPLOS(`concat('Asiento ', ${NUMERO('d.id')})`, 'd.id')}
            FROM (SELECT t.id_transaccion AS id, COALESCE(SUM(m.debe - m.haber), 0) AS diferencia
                    FROM contabilidad.transaccion t LEFT JOIN contabilidad.transaccion_movimiento_cuenta m
                      ON m.id_transaccion = t.id_transaccion AND ${ACTIVA('m')}
                   WHERE t.fecha_transaccion BETWEEN $1::date AND $2::date AND ${ACTIVA('t')}
                   GROUP BY 1 HAVING COALESCE(SUM(m.debe - m.haber), 0) <> 0 OR COUNT(m.id_movimiento) < 2) d`,
  },
  {
    codigo: 'LIBRO_NO_COINCIDE',
    titulo: 'El libro diario suma lo mismo que los asientos',
    nivel: 'BLOQUEA',
    mensaje: 'Los reportes no suman lo mismo que los asientos registrados. Avisa a soporte.',
    sql: `SELECT (a.suma <> l.suma)::int AS cantidad, a.suma - l.suma AS importe
            FROM (SELECT COALESCE(SUM(m.debe), 0) AS suma FROM contabilidad.transaccion_movimiento_cuenta m
                    JOIN contabilidad.transaccion t USING (id_transaccion)
                   WHERE t.fecha_transaccion BETWEEN $1::date AND $2::date AND ${ACTIVA('t')} AND ${ACTIVA('m')}) a,
                 (SELECT COALESCE(SUM(debe), 0) AS suma FROM contabilidad.v_movimiento_contable
                   WHERE fecha_transaccion BETWEEN $1::date AND $2::date) l`,
  },
  {
    codigo: 'CUENTAS_INACTIVAS',
    titulo: 'Cuentas con saldo activas',
    nivel: 'BLOQUEA',
    mensaje: 'Estas cuentas tienen saldo y están inactivas: actívalas o traslada su saldo con un ajuste.',
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS("concat(c.codigo, ' ', c.nombre_cuenta)", 'c.codigo')}
            FROM contabilidad.fn_saldos_de_gestion($1::date, $2::date) s JOIN contabilidad.cuenta c USING (id_cuenta)
            JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta) WHERE NOT (${ACTIVA('c')} AND ${ACTIVA('g')})`,
  },
  {
    codigo: 'COBROS_OBSERVADOS',
    titulo: 'Cobros observados resueltos',
    nivel: 'BLOQUEA',
    mensaje:
      'Hay cobros observados que nadie corrigió: de una clase, quien la dictó; de una matrícula, coordinación; de caja, quien cobró.',
    requiere: ['contabilidad.declaracion_cobro', 'contabilidad.cobro_caja'],
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS('x.numero', 'x.fecha, x.numero')}
            FROM (SELECT numero, fecha FROM contabilidad.declaracion_cobro WHERE estado = 'OBSERVADA'
                  UNION ALL SELECT numero, fecha FROM contabilidad.cobro_caja WHERE estado = 'OBSERVADO') x
           WHERE x.fecha BETWEEN $1::date AND $2::date`,
  },
  {
    codigo: 'CLASES_SIN_DECLARAR',
    titulo: 'Clases con su cobro declarado',
    nivel: 'BLOQUEA',
    mensaje: 'Hay clases cerradas sin decir qué se cobró. Quien las dictó debe volver a enviarlas.',
    requiere: ['contabilidad.v_clase_sin_declarar'],
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS('v.numero', 'v.fecha, v.numero')}
            FROM contabilidad.v_clase_sin_declarar v WHERE v.fecha BETWEEN $1::date AND $2::date`,
  },
  {
    codigo: 'AUXILIARES',
    titulo: 'Saldos de alumnos y tutores iguales al mayor',
    nivel: 'BLOQUEA',
    mensaje: 'Lo que se debe por persona no coincide con su cuenta contable.',
    requiere: ['contabilidad.v_cuadre_auxiliares'],
    sql: `SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(ABS(diferencia)), 0) AS importe, ${EJEMPLOS("concat(codigo, ' ', nombre)", 'codigo')}
            FROM contabilidad.v_cuadre_auxiliares WHERE diferencia <> 0 AND entidad_tipo <> 'SIN_TITULAR' AND $1::date <= $2::date`,
  },
  {
    codigo: 'BANCO_SIN_CONCILIAR',
    titulo: 'Bancos conciliados',
    nivel: 'ADVIERTE',
    mensaje: 'Hay meses sin conciliar con el extracto del banco. Puedes cerrar igual y conciliarlos después.',
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS("concat(b.nombre, ' ', to_char(m, 'MM/YYYY'))", 'm, b.nombre')}
            FROM contabilidad.cuenta_bancaria b
            CROSS JOIN LATERAL generate_series(date_trunc('month', GREATEST(COALESCE(b.desde, $1::date), $1::date))::timestamp, $2::timestamp, interval '1 month') m
           WHERE b.activa AND NOT EXISTS (SELECT 1 FROM contabilidad.conciliacion_cierre c
             WHERE c.id_cuenta_bancaria = b.id_cuenta_bancaria AND c.mes = m::date AND c.estado = 'CERRADA')`,
  },
  {
    codigo: 'SIN_APERTURA',
    titulo: 'Balance de apertura registrado',
    nivel: 'ADVIERTE',
    mensaje: 'La gestión no tiene balance de apertura.',
    sql: `SELECT (COUNT(*) = 0)::int AS cantidad FROM contabilidad.asiento_de_gestion a JOIN contabilidad.gestion_contable g USING (id_gestion)
           WHERE g.fecha_inicio = $1::date AND g.fecha_fin = $2::date AND a.vigente AND a.clase IN ('APERTURA_INICIAL', 'APERTURA')`,
  },
  {
    codigo: 'MOVIMIENTOS_ANTERIORES',
    titulo: 'Sin movimientos anteriores',
    nivel: 'ADVIERTE',
    mensaje:
      'Hay asientos anteriores al balance de apertura o a la primera gestión: podrían estar contados dos veces. Si cierras, sus ingresos y gastos se trasladan a resultados acumulados.',
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS(`concat('Asiento ', ${NUMERO('t.id_transaccion')}, ' del ', to_char(t.fecha_transaccion, 'DD/MM/YYYY'))`, 't.fecha_transaccion')}
            FROM contabilidad.transaccion t
            JOIN (SELECT GREATEST(g.fecha_inicio, o.fecha_transaccion) AS fecha FROM contabilidad.gestion_contable g
                    LEFT JOIN contabilidad.asiento_de_gestion a ON a.id_gestion = g.id_gestion AND a.vigente AND a.clase = 'APERTURA_INICIAL'
                    LEFT JOIN contabilidad.transaccion o ON o.id_transaccion = a.id_transaccion
                   WHERE g.fecha_inicio = $1::date AND g.fecha_fin = $2::date
                     AND NOT EXISTS (SELECT 1 FROM contabilidad.gestion_contable x WHERE x.fecha_inicio < g.fecha_inicio)) ap
              ON t.fecha_transaccion < ap.fecha
           WHERE ${ACTIVA('t')} AND NOT EXISTS (SELECT 1 FROM contabilidad.asiento_de_gestion x WHERE x.id_transaccion = t.id_transaccion)`,
  },
  {
    codigo: 'CLASES_ABIERTAS',
    titulo: 'Clases cerradas',
    nivel: 'BLOQUEA',
    mensaje: 'Hay clases sin cerrar: su ingreso no está registrado. Ciérralas o anúlalas.',
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS("concat('Clase del ', to_char(c.hora_llegada, 'DD/MM/YYYY'))", 'c.hora_llegada')}
            FROM servicios_educativos.clase_por_hora c
           WHERE c.estado_operativo = 'ABIERTA' AND ${ACTIVA('c')} AND c.hora_llegada >= $1::date AND c.hora_llegada < $2::date + 1`,
  },
  {
    codigo: 'CITAS_SIN_RESOLVER',
    titulo: 'Clases del calendario resueltas',
    nivel: 'ADVIERTE',
    mensaje: 'Hay clases del calendario programadas o en curso que nadie cerró ni canceló.',
    requiere: ['servicios_educativos.cita'],
    sql: `SELECT COUNT(*)::int AS cantidad FROM servicios_educativos.cita c
           WHERE c.estado IN ('PROGRAMADA', 'EN_CURSO') AND ${ACTIVA('c')} AND c.inicio >= $1::date AND c.inicio < $2::date + 1`,
  },
  {
    codigo: 'COBROS_POR_CONFIRMAR',
    titulo: 'Cobros confirmados',
    nivel: 'ADVIERTE',
    mensaje: 'Hay cobros o rebajas que nadie confirmó. Si cierras así, se asentarán en la gestión siguiente.',
    requiere: ['contabilidad.declaracion_cobro', 'contabilidad.cobro_caja'],
    sql: `SELECT COUNT(*)::int AS cantidad, ${EJEMPLOS('x.numero', 'x.fecha, x.numero')}
            FROM (SELECT numero, fecha FROM contabilidad.declaracion_cobro WHERE estado = 'POR_CONFIRMAR'
                  UNION ALL SELECT numero, fecha FROM contabilidad.cobro_caja WHERE estado = 'POR_REVISAR'
                  UNION ALL SELECT b.numero, b.fecha FROM contabilidad.rebaja_deuda b LEFT JOIN contabilidad.cobro_caja c USING (id_cobro)
                   WHERE b.estado IN ('POR_AUTORIZAR', 'POR_REVISAR') AND COALESCE(c.estado, 'REVISADO') NOT IN ('POR_REVISAR', 'OBSERVADO')) x
           WHERE x.fecha BETWEEN $1::date AND $2::date`,
  },
  {
    codigo: 'PAQUETES_POR_CONFIRMAR',
    titulo: 'Paquetes de horas confirmados',
    nivel: 'ADVIERTE',
    mensaje: 'Hay paquetes vendidos cuyo dinero nadie confirmó. Si cierras así, se asentarán en la gestión siguiente.',
    requiere: ['contabilidad.paquete_alumno'],
    sql: `SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(p.efectivo + p.qr), 0) AS importe, ${EJEMPLOS('p.numero', 'p.fecha_venta, p.numero')}
            FROM contabilidad.paquete_alumno p
           WHERE p.estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND p.id_cobro IS NULL AND p.fecha_venta BETWEEN $1::date AND $2::date`,
  },
  {
    codigo: 'CAJAS_SIN_CERRAR',
    titulo: 'Cajas cerradas',
    nivel: 'ADVIERTE',
    mensaje: 'Hay cajas que movieron dinero y nadie cerró.',
    sql: `SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(d.total), 0) AS importe, ${EJEMPLOS("to_char(d.fecha, 'DD/MM/YYYY')", 'd.fecha')}
            FROM (SELECT m.fecha, m.cajero, m.id_tienda, SUM(m.efectivo + m.qr) AS total FROM contabilidad.v_movimiento_caja m
                   WHERE m.id_cierre IS NULL AND m.cajero IS NOT NULL AND m.id_tienda IS NOT NULL AND m.fecha BETWEEN $1::date AND $2::date
                   GROUP BY 1, 2, 3) d`,
  },
  {
    codigo: 'LIQUIDACIONES_EN_BORRADOR',
    titulo: 'Liquidaciones de tutores registradas',
    nivel: 'ADVIERTE',
    mensaje: 'Hay liquidaciones de tutores en borrador: lo que se les debe no está en la contabilidad.',
    sql: `SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(p.total), 0) AS importe FROM contabilidad.pago_tutor p
           WHERE p.estado_pago = 'BORRADOR' AND ${ACTIVA('p')}
             AND (p.periodo_inicio AT TIME ZONE 'America/La_Paz')::date BETWEEN $1::date AND $2::date`,
  },
  {
    codigo: 'CLASES_SIN_LIQUIDAR',
    titulo: 'Horas de tutores en una liquidación',
    nivel: 'ADVIERTE',
    mensaje:
      'Hay clases y cursos dictados que no están en ninguna liquidación: si cierras así, ese gasto pasará a la gestión siguiente. Prepáralos en «Pago a tutores».',
    requiere: ['contabilidad.v_pendientes_pago_tutor'],
    sql: `SELECT COALESCE(SUM(x.n), 0)::int AS cantidad, COALESCE(SUM(x.importe), 0) AS importe, ${EJEMPLOS("concat(x.nombre, ': ', x.n, CASE WHEN x.n = 1 THEN ' clase, Bs ' ELSE ' clases, Bs ' END, x.importe)", 'x.importe DESC, x.nombre')}
            FROM (SELECT CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre, COUNT(*) AS n, SUM(v.importe) AS importe
                    FROM contabilidad.v_pendientes_pago_tutor v JOIN persona.persona_tutor t USING (id_tutor) JOIN persona.persona p USING (id_persona)
                   WHERE COALESCE(v.confirmada, v.segundos > 0) AND v.hora_llegada >= $1::date AND v.hora_llegada < $2::date + 1
                   GROUP BY p.id_persona) x`,
  },
  {
    codigo: 'SALDOS_SIN_TITULAR',
    titulo: 'Saldos por cobrar y pagar con titular',
    nivel: 'ADVIERTE',
    mensaje: 'Hay saldos por cobrar o por pagar en cuentas que no son de nadie.',
    requiere: ['contabilidad.v_cuadre_auxiliares'],
    sql: `SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(ABS(mayor)), 0) AS importe, ${EJEMPLOS("concat(codigo, ' ', nombre)", 'codigo')}
            FROM contabilidad.v_cuadre_auxiliares WHERE entidad_tipo = 'SIN_TITULAR' AND $1::date <= $2::date`,
  },
  {
    codigo: 'INVENTARIO',
    titulo: 'Inventario igual a la contabilidad',
    nivel: 'ADVIERTE',
    mensaje:
      'El valor de la mercadería no coincide hoy con su cuenta contable. Mira de dónde sale la diferencia en «Inventario y contabilidad».',
    sql: `SELECT (ROUND(i.valor, 2) <> l.valor)::int AS cantidad, ROUND(i.valor, 2) - l.valor AS importe
            FROM (SELECT COALESCE(SUM(valor_total), 0) AS valor FROM inventario.v_stock_bien WHERE es_producto_tienda) i,
                 (SELECT COALESCE(SUM(m.debe - m.haber), 0) AS valor FROM contabilidad.v_movimiento_contable m
                   WHERE $1::date <= $2::date AND m.id_cuenta IN (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa
                          WHERE codigo = 'EXISTENCIAS_PRODUCTO_TIENDA')) l`,
  },
  {
    codigo: 'CAJA_EN_NEGATIVO',
    titulo: 'Caja y bancos sin saldo negativo',
    nivel: 'ADVIERTE',
    mensaje: 'Una cuenta de efectivo o banco quedó en negativo: falta un ingreso o sobra un pago.',
    sql: `SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(s.saldo), 0) AS importe, ${EJEMPLOS("concat(c.codigo, ' ', c.nombre_cuenta)", 'c.codigo')}
            FROM contabilidad.fn_saldos_de_gestion($1::date, $2::date) s JOIN contabilidad.cuenta c USING (id_cuenta)
           WHERE s.saldo < 0 AND s.id_cuenta IN (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa
                                                  WHERE codigo LIKE 'CANAL\\_%')`,
  },
];
