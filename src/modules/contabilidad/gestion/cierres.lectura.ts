import { EntityManager } from 'typeorm';
import { ASIENTOS_DE_CIERRE, Fila } from './gestion.comun';
import { nombreDe } from './gestion.repository';

/** Paquetes de cierre de una gestión, el más reciente primero, con sus asientos y sus inversos. */
export async function leerCierres(
  manager: EntityManager,
  idGestion: string,
  idCierre: string | null = null,
): Promise<Fila[]> {
  const cierres = (await manager.query(
    `SELECT c.id_cierre::text AS id, c.numero, c.estado, c.ingresos, c.gastos, c.resultado, c.trasladado,
            CASE WHEN c.resultado > 0 THEN 'UTILIDAD' WHEN c.resultado < 0 THEN 'PERDIDA' ELSE 'SIN_RESULTADO' END AS tipo,
            c.aceptadas, ${nombreDe('p')} AS cerrado_por, c.cerrado_en, ${nombreDe('r')} AS reabierto_por, c.reabierto_en, c.motivo_reapertura,
            (SELECT COALESCE(json_agg(json_build_object('clase', a.clase, 'id_transaccion', a.id_transaccion::text, 'numero', n.numero,
                      'fecha', t.fecha_transaccion::text,
                      'importe', (SELECT SUM(m.debe)::text FROM contabilidad.transaccion_movimiento_cuenta m WHERE m.id_transaccion = a.id_transaccion),
                      'numero_reverso', nr.numero) ORDER BY a.id_transaccion), '[]')
               FROM contabilidad.asiento_de_gestion a
               JOIN contabilidad.transaccion t ON t.id_transaccion = a.id_transaccion AND t.id_transaccion_revertida IS NULL
               LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = a.id_transaccion
               LEFT JOIN contabilidad.transaccion inverso ON inverso.id_transaccion_revertida = a.id_transaccion
               LEFT JOIN contabilidad.asiento_numero nr ON nr.id_transaccion = inverso.id_transaccion
              WHERE a.id_cierre = c.id_cierre) AS asientos
       FROM contabilidad.cierre_gestion c
       JOIN persona.persona p ON p.id_persona = c.cerrado_por
       LEFT JOIN persona.persona r ON r.id_persona = c.reabierto_por
      WHERE c.id_gestion = $1 AND ($2::bigint IS NULL OR c.id_cierre = $2) ORDER BY c.id_cierre DESC`,
    [idGestion, idCierre],
  )) as Array<Fila & { asientos: Array<{ clase: string }> }>;
  return cierres.map((cierre) => ({
    ...cierre,
    asientos: cierre.asientos.map((asiento) => ({ ...asiento, titulo: ASIENTOS_DE_CIERRE[asiento.clase]?.titulo })),
  }));
}
