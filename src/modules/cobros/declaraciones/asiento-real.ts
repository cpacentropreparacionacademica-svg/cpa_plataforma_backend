import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { Db } from '../cobros.comun';
import { CONFIGURACION, Cuenta } from '../cuentas-cobros.service';
import type { Concepto } from '../dominio/asiento-declaracion';

export interface LineaReal {
  /** `OTRA`: una cuenta que ya no está configurada para los cobros. */
  concepto: Concepto | 'OTRA';
  cuenta: Cuenta | null;
  debe: string;
  haber: string;
}

/** Con la misma forma, el que saldría al confirmar y el que ya está en los libros. */
export interface AsientoVisto {
  definitivo: boolean;
  fecha: string;
  contado: boolean;
  lineas: LineaReal[];
  total: string;
}

export const sumaDebe = (lineas: Array<{ debe: string }>): string =>
  aImporte(lineas.reduce((total, { debe }) => total + aCentavos(debe), 0));

const DE_CLASE = (
  [
    'CAJA',
    'BANCO_QR',
    'DESCUENTO',
    'INGRESO',
    'INGRESO_CURSO',
    'SOBRANTE',
    'RECUPERACION',
    'OTRO_INGRESO',
    'SALDO_ANTERIOR',
  ] as const
)
  .map((concepto) => `('${concepto}', '${CONFIGURACION[concepto]}')`)
  .join(', ');

/** Las líneas tal como están en el mayor, por asiento. El concepto se deduce de la cuenta. */
export async function asientosReales(db: Db, ids: string[]): Promise<Map<string, LineaReal[]>> {
  if (!ids.length) return new Map();
  const filas = (await db.query(
    `SELECT m.id_transaccion::text AS id, json_agg(json_build_object(
              'concepto', CASE a.entidad_tipo
                WHEN 'ESTUDIANTE_PAQUETE_DIFERIDO' THEN 'PAQUETE' WHEN 'ESTUDIANTE_A_FAVOR' THEN 'SALDO_A_FAVOR' WHEN 'TUTOR_CXC' THEN 'CXC_TUTOR'
                WHEN 'ESTUDIANTE_CXC' THEN CASE WHEN EXISTS (
                  SELECT 1 FROM contabilidad.partida_aplicacion x JOIN contabilidad.partida_abierta p USING (id_partida)
                   WHERE x.id_transaccion = m.id_transaccion AND x.id_movimiento = m.id_movimiento AND p.importe < 0) THEN 'SALDO_EN_DEUDA' ELSE 'CXC_ALUMNO' END
                ELSE COALESCE((SELECT v.concepto FROM (VALUES ${DE_CLASE}) AS v(concepto, codigo)
                                 JOIN contabilidad.configuracion_cuenta_operativa o ON o.codigo = v.codigo
                                WHERE o.id_cuenta = m.id_cuenta
                                -- Un cargo y un sobrante pueden compartir cuenta: es del cargo la línea que suma lo mismo.
                                ORDER BY (v.concepto = 'OTRO_INGRESO') = (m.haber = (SELECT SUM(r.importe) FROM contabilidad.cobro_caja q
                                           JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version)
                                          WHERE q.id_transaccion = m.id_transaccion AND r.clase_cargo = 'OTRO')) DESC NULLS LAST, v.concepto = 'OTRO_INGRESO' LIMIT 1), 'OTRA') END,
              'cuenta', json_build_object('codigo', c.codigo, 'nombre', c.nombre_cuenta),
              'debe', m.debe::numeric(12,2)::text, 'haber', m.haber::numeric(12,2)::text) ORDER BY m.id_movimiento) AS lineas
       FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.cuenta c USING (id_cuenta)
       LEFT JOIN LATERAL (SELECT z.entidad_tipo FROM contabilidad.cuenta_asignacion z WHERE z.id_cuenta = m.id_cuenta
                           ORDER BY z.id_cuenta_asignacion LIMIT 1) a ON true
      WHERE m.id_transaccion = ANY ($1::bigint[]) GROUP BY m.id_transaccion`,
    [ids],
  )) as Array<{ id: string; lineas: LineaReal[] }>;
  return new Map(filas.map(({ id, lineas }) => [id, lineas]));
}
