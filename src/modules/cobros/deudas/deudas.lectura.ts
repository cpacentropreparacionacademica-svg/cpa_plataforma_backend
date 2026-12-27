import { Injectable } from '@nestjs/common';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { Db, exigirId, Fila, noEncontrado, nombreDe } from '../cobros.comun';
import { Responsable, RESPONSABLE } from './responsable';

export interface Partida {
  id: string;
  /** Desde cuándo lo debe. */
  fecha: string;
  /** La de su asiento: un pago no puede ser anterior. */
  fecha_contable: string;
  dias: number;
  documento: string;
  concepto: string;
  importe: string;
  /** Todo lo que ya la bajó. De eso, cuánto fue rebaja y cuánto se dio por perdido: lo demás es lo que pagó. */
  pagado: string;
  rebajado: string;
  castigado: string;
  /** Lo que falta de verdad: sin lo que ya se cobró o se rebajó y espera el check. */
  saldo: string;
  por_revisar: string;
  por_revisar_pagado: string;
  por_revisar_rebajado: string;
}

const HOY = `${AHORA}::date`;
/** De lo apartado de una deuda, lo que es rebaja y no pago. */
export const REBAJA_POR_REVISAR = (partida: string) => `COALESCE((SELECT SUM(w.importe) FROM contabilidad.rebaja_deuda w
  WHERE w.id_partida = ${partida} AND w.estado = 'POR_REVISAR'), 0)`;
/** De lo ya asentado contra una deuda (`p`), lo que no es dinero que pagó. */
export const APLICADO = `y.rebajado::numeric(12,2)::text AS rebajado, y.castigado::numeric(12,2)::text AS castigado`;
export const DE_APLICADO = `CROSS JOIN LATERAL (SELECT
    COALESCE((SELECT SUM(w.importe) FROM contabilidad.rebaja_deuda w WHERE w.id_partida = p.id_partida AND w.estado = 'REVISADA'), 0) AS rebajado,
    COALESCE((SELECT SUM(d.importe) FROM contabilidad.castigo_deuda_detalle d JOIN contabilidad.castigo_deuda g USING (id_castigo)
               WHERE d.id_partida = p.id_partida AND g.estado = 'APROBADO'), 0) AS castigado) y`;
/** Lo que se le muestra a quien cobra. La glosa de una reversión lleva el motivo de contabilidad: no sale. */
export const CONCEPTO_EN_CAJA = `CASE WHEN t.id_transaccion_revertida IS NULL THEN COALESCE(t.glosa, '') ELSE 'Saldo de un asiento anulado' END`;
/** De qué documento viene un asiento, para quien lee un estado de cuenta. */
export const DOCUMENTO = (asiento: string) => `(
  SELECT COALESCE(
    (SELECT c.numero FROM contabilidad.cobro_caja c WHERE c.id_transaccion = ${asiento}),
    (SELECT b.numero FROM contabilidad.rebaja_deuda b WHERE b.id_transaccion = ${asiento} LIMIT 1),
    (SELECT g.numero FROM contabilidad.castigo_deuda g WHERE g.id_transaccion = ${asiento}),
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
    SELECT 0 AS orden, 'COBRO' AS tipo, c.id_cobro AS id FROM contabilidad.cobro_caja c WHERE c.id_transaccion = ${asiento}
    UNION ALL SELECT 1, 'REBAJA', b.id_rebaja FROM contabilidad.rebaja_deuda b WHERE b.id_transaccion = ${asiento}
    UNION ALL SELECT 1, 'CASTIGO', g.id_castigo FROM contabilidad.castigo_deuda g WHERE g.id_transaccion = ${asiento}
    UNION ALL SELECT 1, 'RECIBO', r.id_recibo FROM contabilidad.recibo_cobro r WHERE r.id_transaccion = ${asiento}
    UNION ALL SELECT 2, 'DEVOLUCION', v.id_devolucion FROM contabilidad.devolucion_saldo v WHERE v.id_transaccion = ${asiento}
    UNION ALL SELECT 3, 'DECLARACION', v.id_declaracion FROM contabilidad.declaracion_evento v
               WHERE v.id_transaccion = ${asiento} AND v.tipo = 'CONFIRMADA'
    UNION ALL SELECT 4, 'PAQUETE', q.id_paquete_alumno FROM contabilidad.paquete_alumno q WHERE q.id_transaccion = ${asiento}
    UNION ALL SELECT 5, 'ASIENTO', ${asiento}) o ORDER BY o.orden LIMIT 1)`;

/** El renglón que la originó, si nació en un cobro: sabe desde cuándo se debe y qué es. */
export const DE_COBRO = `LEFT JOIN contabilidad.v_deuda_de_cobro k ON k.id_partida = p.id_partida`;
export const DESDE = `COALESCE(k.desde, p.fecha)`;

/** Lo que quedó debiendo en cobros sin check. No está en los libros ni en sus partidas. */
export interface DeudaPorRevisar {
  /** Vacío si es un paquete vendido aparte. */
  id_cobro: string | null;
  id_paquete_alumno: string | null;
  tipo: 'PAQUETE' | 'PRODUCTO' | 'CARGO';
  clase: 'OTRO' | 'ANTERIOR' | null;
  documento: string;
  concepto: string;
  fecha: string;
  dias: number;
  total: string;
  debe: string;
}
export const porRevisarDe = (db: Db, idEstudiante: string) =>
  db.query(
    `SELECT d.id_cobro::text, d.id_paquete_alumno::text, d.tipo, d.clase_cargo AS clase, d.numero AS documento, d.concepto, d.desde::text AS fecha, ${HOY} - d.desde AS dias, d.total::text, d.debe::text
       FROM contabilidad.v_deuda_por_revisar d WHERE d.id_estudiante = $1 ORDER BY d.desde, d.numero, d.id_renglon`,
    [idEstudiante],
  ) as Promise<DeudaPorRevisar[]>;

/** Lo que deben los alumnos y los tutores, según sus partidas abiertas. */
@Injectable()
export class DeudasLectura {
  async partidas(db: Db, entidad: 'ESTUDIANTE_CXC' | 'TUTOR_CXC', titular: string): Promise<Partida[]> {
    return (await db.query(
      `SELECT p.id_partida::text AS id, ${DESDE}::text AS fecha, p.fecha::text AS fecha_contable, ${HOY} - ${DESDE} AS dias, ${DOCUMENTO('p.id_transaccion')} AS documento,
              ${ORIGEN('p.id_transaccion')} AS origen, COALESCE(k.concepto, t.glosa, '') AS concepto, p.importe::numeric(12,2)::text, p.aplicado::numeric(12,2)::text AS pagado, ${APLICADO},
              (p.saldo - x.apartado)::numeric(12,2)::text AS saldo, x.apartado::numeric(12,2)::text AS por_revisar,
              (x.apartado - x.rebajado)::numeric(12,2)::text AS por_revisar_pagado, x.rebajado::numeric(12,2)::text AS por_revisar_rebajado
         FROM contabilidad.partida_abierta p CROSS JOIN LATERAL (SELECT contabilidad.fn_apartado_partida(p.id_partida) AS apartado, ${REBAJA_POR_REVISAR('p.id_partida')} AS rebajado) x ${DE_APLICADO} JOIN contabilidad.transaccion t USING (id_transaccion)
         ${DE_COBRO}
        WHERE p.entidad_tipo = $1 AND COALESCE(p.id_estudiante, p.id_tutor) = $2 AND p.saldo <> 0
        ORDER BY 2, p.id_partida`,
      [entidad, titular],
    )) as Partida[];
  }

  /** Lo que debe hoy, documento por documento, y todo lo que pasó con su cuenta. */
  async estadoDeCuenta(db: Db, idEstudiante: string) {
    const que = 'No se encontró al alumno.';
    const [persona] = (await db.query(
      `SELECT e.id_persona::text AS id, ${nombreDe('p')} AS nombre, NULLIF(btrim(p.telefono), '') AS telefono, ${RESPONSABLE('e.id_persona')} AS responsable FROM persona.persona_estudiante e
         JOIN persona.persona p USING (id_persona) WHERE e.id_persona = $1`,
      [exigirId(idEstudiante, que)],
    )) as Array<{ id: string; nombre: string; telefono: string | null; responsable: Responsable }>;
    if (!persona) throw noEncontrado(que);
    const { telefono, responsable, ...alumno } = persona;
    const [pendientes, [aFavor], origenes, deudasPorRevisar, movimientos] = await Promise.all([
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
      porRevisarDe(db, idEstudiante),
      db.query(
        `SELECT m.fecha_transaccion::text AS fecha, ${DOCUMENTO('COALESCE(m.id_transaccion_revertida, m.id_transaccion)')} AS documento,
                ${ORIGEN('COALESCE(m.id_transaccion_revertida, m.id_transaccion)')} AS origen,
                n.numero AS numero_asiento, m.id_transaccion::text AS id_asiento, m.id_movimiento::text, m.es_reversion AS anulacion,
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
      ) as Promise<Array<Record<'id_movimiento' | 'fecha' | 'cargo' | 'abono' | 'saldo', string>>>,
    ]);
    const [{ usado }] = (await db.query(
      `SELECT COALESCE(SUM(saldo_a_favor), 0)::text AS usado FROM contabilidad.cobro_caja WHERE id_estudiante = $1 AND estado IN ('POR_REVISAR', 'OBSERVADO')`,
      [idEstudiante],
    )) as Array<{ usado: string }>;
    const enLibros = movimientos.at(-1)?.saldo ?? '0.00';
    const sumar = (campo: 'por_revisar' | 'por_revisar_pagado' | 'por_revisar_rebajado') =>
      pendientes.reduce((suma, fila) => suma + aCentavos(fila[campo]), 0);
    const porRevisar = sumar('por_revisar');
    return {
      // Lo cobrado en caja todavía no está en los libros, pero ya no lo debe.
      ...{ alumno, telefono, responsable },
      ...{ saldo: aImporte(aCentavos(enLibros) - porRevisar + aCentavos(usado)), saldo_en_libros: enLibros },
      ...{
        por_revisar_pagado: aImporte(sumar('por_revisar_pagado')),
        por_revisar_rebajado: aImporte(sumar('por_revisar_rebajado')),
      },
      ...{ por_revisar: aImporte(porRevisar), saldo_a_favor: aFavor, saldo_a_favor_origen: origenes },
      // Todavía no está en los libros: no se suma al saldo.
      debe_por_revisar: aImporte(deudasPorRevisar.reduce((suma, { debe }) => suma + aCentavos(debe), 0)),
      deudas_por_revisar: deudasPorRevisar,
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
