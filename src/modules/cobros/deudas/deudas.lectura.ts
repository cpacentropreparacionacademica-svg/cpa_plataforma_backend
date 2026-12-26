import { Injectable } from '@nestjs/common';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { parametro } from '../../agenda/agenda.errores';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { Db, exigirId, Fila, noEncontrado, nombreDe } from '../cobros.comun';

export interface Partida {
  id: string;
  fecha: string;
  dias: number;
  documento: string;
  concepto: string;
  importe: string;
  pagado: string;
  saldo: string;
}

const HOY = `${AHORA}::date`;
const TRAMOS: Array<[nombre: string, condicion: string]> = [
  ['de_0_a_30', 'dias <= 30'],
  ['de_31_a_60', 'dias BETWEEN 31 AND 60'],
  ['de_61_a_90', 'dias BETWEEN 61 AND 90'],
  ['mas_de_90', 'dias > 90'],
];

/** De qué documento viene un asiento, para quien lee un estado de cuenta. */
export const DOCUMENTO = (asiento: string) => `(
  SELECT COALESCE(
    (SELECT d.numero FROM contabilidad.declaracion_evento v JOIN contabilidad.declaracion_cobro d USING (id_declaracion)
      WHERE v.id_transaccion = ${asiento} AND v.tipo = 'CONFIRMADA' LIMIT 1),
    (SELECT q.numero FROM contabilidad.paquete_alumno q WHERE q.id_transaccion = ${asiento} LIMIT 1),
    (SELECT r.numero FROM contabilidad.recibo_cobro r WHERE r.id_transaccion = ${asiento}),
    (SELECT v.numero FROM contabilidad.devolucion_saldo v WHERE v.id_transaccion = ${asiento}),
    (SELECT l.numero FROM contabilidad.pago_tutor l WHERE ${asiento} IN (l.id_transaccion_devengo, l.id_transaccion_pago) LIMIT 1),
    (SELECT n.numero FROM contabilidad.asiento_numero n WHERE n.id_transaccion = ${asiento})))`;

/** Ese mismo documento, para abrirlo, imprimirlo o anularlo. `ASIENTO`: un asiento manual, sin documento. */
const ORIGEN = (asiento: string) => `(
  SELECT json_build_object('tipo', o.tipo, 'id', o.id::text) FROM (
    SELECT 1 AS orden, 'RECIBO' AS tipo, r.id_recibo AS id FROM contabilidad.recibo_cobro r WHERE r.id_transaccion = ${asiento}
    UNION ALL SELECT 2, 'DEVOLUCION', v.id_devolucion FROM contabilidad.devolucion_saldo v WHERE v.id_transaccion = ${asiento}
    UNION ALL SELECT 3, 'DECLARACION', v.id_declaracion FROM contabilidad.declaracion_evento v
               WHERE v.id_transaccion = ${asiento} AND v.tipo = 'CONFIRMADA'
    UNION ALL SELECT 4, 'PAQUETE', q.id_paquete_alumno FROM contabilidad.paquete_alumno q WHERE q.id_transaccion = ${asiento}
    UNION ALL SELECT 5, 'ASIENTO', ${asiento}) o ORDER BY o.orden LIMIT 1)`;

/** Con el signo de una deuda: lo que el centro le debe al alumno, resta. */
export const COMO_DEUDA = `CASE p.entidad_tipo WHEN 'ESTUDIANTE_A_FAVOR' THEN -p.saldo ELSE p.saldo END`;

/** Lo que deben los alumnos y los tutores, según sus partidas abiertas. */
@Injectable()
export class DeudasLectura {
  async porAlumno(db: Db, query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    for (const nombre of Object.keys(query)) {
      if (!['search', 'page', 'limit', 'offset'].includes(nombre)) {
        throw parametro(nombre.slice(0, 40), `El filtro ${nombre.slice(0, 40)} no es válido aquí.`);
      }
    }
    const base = `
      WITH abiertas AS (
        SELECT p.id_estudiante, ${COMO_DEUDA} AS saldo, p.fecha, ${HOY} - p.fecha AS dias
          FROM contabilidad.partida_abierta p JOIN persona.persona alumno ON alumno.id_persona = p.id_estudiante
         WHERE p.entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR') AND p.saldo <> 0 AND strpos(${sinTildes(nombreDe('alumno'))}, ${sinTildes('$1')}) > 0),
      tramos AS (
        SELECT id_estudiante, SUM(saldo) AS saldo, MIN(fecha) FILTER (WHERE saldo > 0) AS desde,
               COALESCE(-SUM(saldo) FILTER (WHERE saldo < 0), 0) AS a_favor,
               ${TRAMOS.map(([nombre, si]) => `COALESCE(SUM(saldo) FILTER (WHERE saldo > 0 AND ${si}), 0) AS ${nombre}`).join(', ')}
          FROM abiertas GROUP BY id_estudiante)`;
    const importes = ['saldo', 'a_favor', ...TRAMOS.map(([nombre]) => nombre)];
    const texto = typeof query.search === 'string' ? query.search.trim().slice(0, 80) : '';
    const [[totales], alumnos] = (await Promise.all([
      db.query(
        `${base} SELECT COUNT(*)::int AS total, ${importes.map((uno) => `COALESCE(SUM(${uno}), 0)::numeric(14,2)::text AS ${uno}`).join(', ')} FROM tramos`,
        [texto],
      ),
      db.query(
        `${base} SELECT t.id_estudiante::text AS id, ${nombreDe('p')} AS nombre, t.desde::text, (${HOY} - t.desde) AS dias,
                ${importes.map((uno) => `t.${uno}::numeric(14,2)::text`).join(', ')}
           FROM tramos t JOIN persona.persona p ON p.id_persona = t.id_estudiante
          ORDER BY t.saldo DESC, t.id_estudiante LIMIT ${limit} OFFSET ${offset}`,
        [texto],
      ),
    ])) as [Fila[], Fila[]];
    const { total, ...sumas } = totales;
    return { total, totales: sumas, alumnos };
  }

  async partidas(db: Db, entidad: 'ESTUDIANTE_CXC' | 'TUTOR_CXC', titular: string): Promise<Partida[]> {
    return (await db.query(
      `SELECT p.id_partida::text AS id, p.fecha::text, ${HOY} - p.fecha AS dias, ${DOCUMENTO('p.id_transaccion')} AS documento,
              ${ORIGEN('p.id_transaccion')} AS origen, COALESCE(t.glosa, '') AS concepto, p.importe::numeric(12,2)::text, p.aplicado::numeric(12,2)::text AS pagado,
              p.saldo::numeric(12,2)::text
         FROM contabilidad.partida_abierta p JOIN contabilidad.transaccion t USING (id_transaccion)
        WHERE p.entidad_tipo = $1 AND COALESCE(p.id_estudiante, p.id_tutor) = $2 AND p.saldo <> 0
        ORDER BY p.fecha, p.id_partida`,
      [entidad, titular],
    )) as Partida[];
  }

  /** Lo que debe hoy, documento por documento, y todo lo que pasó con su cuenta. */
  async estadoDeCuenta(db: Db, idEstudiante: string) {
    const que = 'No se encontró al alumno.';
    const [alumno] = (await db.query(
      `SELECT e.id_persona::text AS id, ${nombreDe('p')} AS nombre FROM persona.persona_estudiante e
         JOIN persona.persona p USING (id_persona) WHERE e.id_persona = $1`,
      [exigirId(idEstudiante, que)],
    )) as Array<{ id: string; nombre: string }>;
    if (!alumno) throw noEncontrado(que);
    const [pendientes, [aFavor], origenes, movimientos] = await Promise.all([
      this.partidas(db, 'ESTUDIANTE_CXC', idEstudiante),
      // Lo apartado es lo que ya se eligió usar en clases que todavía no se confirmaron.
      db.query(
        `SELECT total::text, (total - disponible)::numeric(12,2)::text AS reservado, disponible::numeric(12,2)::text
           FROM (SELECT COALESCE(SUM(disponible), 0)::numeric(12,2) AS total, contabilidad.fn_saldo_a_favor($1, ${HOY}) AS disponible
                   FROM contabilidad.fn_partidas_a_favor($1)) x`,
        [idEstudiante],
      ) as Promise<Array<{ total: string; reservado: string; disponible: string }>>,
      // De qué cobro salió cada saldo, mientras quede algo.
      db.query(
        `SELECT p.fecha::text, ${DOCUMENTO('p.id_transaccion')} AS documento, ${ORIGEN('p.id_transaccion')} AS origen, n.numero AS numero_asiento, p.id_transaccion::text AS id_asiento,
                COALESCE(t.glosa, '') AS concepto, ${nombreDe('q')} AS registrado_por, p.importe::numeric(12,2)::text,
                (p.importe - p.disponible)::numeric(12,2)::text AS usado, p.disponible::numeric(12,2)::text AS queda
           FROM contabilidad.fn_partidas_a_favor($1) p JOIN contabilidad.transaccion t USING (id_transaccion)
           LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion) LEFT JOIN persona.persona q ON q.id_persona = t.id_usuario_creador
          ORDER BY p.fecha, p.id_partida`,
        [idEstudiante],
      ) as Promise<Fila[]>,
      db.query(
        `SELECT m.fecha_transaccion::text AS fecha, ${DOCUMENTO('COALESCE(m.id_transaccion_revertida, m.id_transaccion)')} AS documento,
                ${ORIGEN('COALESCE(m.id_transaccion_revertida, m.id_transaccion)')} AS origen,
                n.numero AS numero_asiento, m.id_transaccion::text AS id_asiento, m.es_reversion AS anulacion,
                EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = m.id_transaccion) AS anulado, m.glosa AS concepto,
                m.debe::numeric(12,2)::text AS cargo, m.haber::numeric(12,2)::text AS abono,
                (SUM(m.debe - m.haber) OVER (ORDER BY m.fecha_transaccion, m.id_transaccion, m.id_movimiento))::numeric(14,2)::text AS saldo
           FROM contabilidad.v_movimiento_contable m LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
          WHERE m.id_cuenta IN (SELECT a.id_cuenta FROM contabilidad.cuenta_asignacion a
                                 WHERE a.entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR') AND a.id_persona_estudiante = $1)
            -- Cargar o abonar siempre deja rastro en las partidas. Cerrar y abrir el año no: solo pasa el saldo de libro.
            AND (EXISTS (SELECT 1 FROM contabilidad.partida_abierta b WHERE b.id_movimiento = m.id_movimiento)
              OR EXISTS (SELECT 1 FROM contabilidad.partida_aplicacion x
                          WHERE x.id_transaccion = m.id_transaccion AND x.id_movimiento = m.id_movimiento))
          ORDER BY m.fecha_transaccion, m.id_transaccion, m.id_movimiento`,
        [idEstudiante],
      ) as Promise<Array<{ saldo: string }>>,
    ]);
    return {
      ...{ alumno, saldo: movimientos.at(-1)?.saldo ?? '0.00', saldo_a_favor: aFavor, saldo_a_favor_origen: origenes },
      ...{ pendientes, movimientos },
    };
  }

  async recibo(db: Db, id: string) {
    const que = 'No se encontró el recibo.';
    const [recibo] = (await db.query(
      `SELECT r.id_recibo::text AS id, r.numero, r.fecha::text, r.efectivo::text, r.qr::text, r.referencia_qr, r.saldo_a_favor::text, r.queda_a_favor::text, r.observacion,
              CASE WHEN r.id_estudiante IS NULL THEN 'TUTOR' ELSE 'ALUMNO' END AS de,
              json_build_object('id', COALESCE(r.id_estudiante, r.id_tutor)::text, 'nombre', ${nombreDe('p')}) AS titular,
              n.numero AS numero_asiento, r.id_transaccion::text AS id_asiento,
              EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = r.id_transaccion) AS anulado,
              (SELECT COALESCE(json_agg(json_build_object('documento', ${DOCUMENTO('b.id_transaccion')}, 'fecha', b.fecha::text,
                        'importe', a.importe::text, 'saldo', b.saldo::text) ORDER BY b.fecha, b.id_partida), '[]')
                 FROM contabilidad.partida_aplicacion a JOIN contabilidad.partida_abierta b USING (id_partida)
                WHERE a.id_transaccion = r.id_transaccion AND b.importe > 0 AND b.entidad_tipo <> 'ESTUDIANTE_A_FAVOR') AS aplicado
         FROM contabilidad.recibo_cobro r
         LEFT JOIN persona.persona_tutor t USING (id_tutor)
         JOIN persona.persona p ON p.id_persona = COALESCE(r.id_estudiante, t.id_persona)
         LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
        WHERE r.id_recibo = $1`,
      [exigirId(id, que)],
    )) as Array<Fila & { id: string; numero: string; id_asiento: string }>;
    if (!recibo) throw noEncontrado(que);
    return recibo;
  }
}
