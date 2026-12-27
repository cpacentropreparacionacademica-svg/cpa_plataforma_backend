import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { Db, exigirId, Fila, noEncontrado, nombreDe } from '../cobros.comun';
import { DeudasLectura } from '../deudas/deudas.lectura';

/** El efectivo declarado por clase: se entrega al centro cuando el contador lo cuenta. */
const DECLARADO = `SELECT COALESCE(SUM(a.efectivo), 0) AS efectivo FROM contabilidad.declaracion_alumno a
  WHERE a.id_declaracion = d.id_declaracion AND a.version = d.version`;
const PENDIENTE = `d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')`;

@Injectable()
export class ReportesCobrosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly deudas: DeudasLectura,
  ) {}

  /** Cuánto efectivo tiene cada tutor: lo que aún no rindió y lo que le faltó al rendir. */
  async rendicion(idTutor: string | null = null) {
    const tutores = (await this.dataSource.query(
      `SELECT x.*, (x.por_rendir::numeric + x.faltante::numeric)::numeric(12,2)::text AS en_su_poder FROM (
         SELECT t.id_tutor::text AS id, ${nombreDe('p')} AS nombre,
                COALESCE(pen.efectivo, 0)::numeric(12,2)::text AS por_rendir, COALESCE(pen.clases, 0)::int AS clases, pen.desde::text,
                COALESCE(fal.saldo, 0)::numeric(12,2)::text AS faltante
           FROM persona.persona_tutor t JOIN persona.persona p USING (id_persona)
           LEFT JOIN LATERAL (SELECT SUM(e.efectivo) AS efectivo, COUNT(*) AS clases, MIN(d.fecha) AS desde
                                FROM contabilidad.declaracion_cobro d CROSS JOIN LATERAL (${DECLARADO}) e
                               WHERE d.id_tutor = t.id_tutor AND ${PENDIENTE} AND e.efectivo > 0) pen ON true
           LEFT JOIN LATERAL (SELECT SUM(b.saldo) AS saldo FROM contabilidad.partida_abierta b
                               WHERE b.entidad_tipo = 'TUTOR_CXC' AND b.id_tutor = t.id_tutor) fal ON true
          WHERE $1::bigint IS NULL OR t.id_tutor = $1) x
        WHERE $1::bigint IS NOT NULL OR x.por_rendir::numeric <> 0 OR x.faltante::numeric <> 0
        ORDER BY x.por_rendir::numeric + x.faltante::numeric DESC, x.id::bigint`,
      [idTutor],
    )) as Array<Fila & { por_rendir: string; faltante: string }>;
    const suma = (campo: 'por_rendir' | 'faltante') =>
      (tutores.reduce((total, fila) => total + Math.round(Number(fila[campo]) * 100), 0) / 100).toFixed(2);
    return { totales: { por_rendir: suma('por_rendir'), faltante: suma('faltante') }, tutores };
  }

  async rendicionDe(id: string) {
    const que = 'No se encontró al tutor.';
    const {
      tutores: [tutor],
    } = await this.rendicion(exigirId(id, que));
    if (!tutor) throw noEncontrado(que);
    const [clases, faltantes, entregas] = await Promise.all([
      this.dataSource.query(
        `SELECT d.id_declaracion::text AS id, d.numero, c.numero AS numero_clase, d.fecha::text, d.estado,
                e.efectivo::numeric(12,2)::text AS efectivo, d.efectivo_recibido::text
           FROM contabilidad.declaracion_cobro d JOIN servicios_educativos.cita c USING (id_cita) CROSS JOIN LATERAL (${DECLARADO}) e
          WHERE d.id_tutor = $1 AND ${PENDIENTE} AND e.efectivo > 0 ORDER BY d.fecha, d.id_declaracion`,
        [id],
      ) as Promise<Fila[]>,
      this.deudas.partidas(this.dataSource, 'TUTOR_CXC', id),
      this.dataSource.query(
        `SELECT r.id_recibo::text AS id, r.numero, r.fecha::text, (r.efectivo + r.qr)::text AS importe,
                EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = r.id_transaccion) AS anulado
           FROM contabilidad.recibo_cobro r WHERE r.id_tutor = $1 ORDER BY r.fecha DESC, r.id_recibo DESC LIMIT 100`,
        [id],
      ) as Promise<Fila[]>,
    ]);
    return { ...tutor, clases, faltantes, entregas };
  }

  /** Auxiliares contra el mayor, en una sola foto de la base. */
  cuadre() {
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const grupos = (await manager.query(
        `SELECT entidad_tipo AS auxiliar_de, COUNT(*)::int AS cuentas, SUM(mayor)::numeric(14,2)::text AS mayor,
                SUM(auxiliar)::numeric(14,2)::text AS auxiliar, SUM(diferencia)::numeric(14,2)::text AS diferencia,
                COALESCE(SUM(prepago_sin_horas), 0)::numeric(14,2)::text AS prepago_sin_horas
           FROM contabilidad.v_cuadre_auxiliares GROUP BY 1 ORDER BY 1`,
      )) as Fila[];
      const diferencias = (await manager.query(
        `SELECT entidad_tipo AS auxiliar_de, codigo, nombre, mayor::numeric(14,2)::text, auxiliar::numeric(14,2)::text,
                diferencia::numeric(14,2)::text FROM contabilidad.v_cuadre_auxiliares WHERE diferencia <> 0 ORDER BY abs(diferencia) DESC, codigo LIMIT 200`,
      )) as Array<Fila & { auxiliar_de: string }>;
      const incidencias = (await manager.query(
        `SELECT incidencia, documento, detalle FROM contabilidad.v_incidencias_cobros ORDER BY 1, 2 LIMIT 200`,
      )) as Fila[];
      return {
        // Lo que está a nombre de nadie viene de antes y se avisa aparte: no es un descuadre de los cobros.
        cuadra: !incidencias.length && diferencias.every(({ auxiliar_de }) => auxiliar_de === 'SIN_TITULAR'),
        grupos,
        diferencias,
        incidencias,
      };
    });
  }

  /** Los números de la portada del contador. */
  async resumen(query: Record<string, unknown>, db: Db = this.dataSource) {
    const desde = query.desde ? exigirFecha(query.desde, 'desde') : null;
    const hasta = query.hasta ? exigirFecha(query.hasta, 'hasta') : null;
    const [fila] = (await db.query(
      `SELECT
         (SELECT json_build_object('declaraciones', COUNT(*), 'importe', COALESCE(SUM(i.precio), 0)::numeric(14,2)::text)
            FROM contabilidad.declaracion_cobro d CROSS JOIN LATERAL (SELECT SUM(a.precio - a.descuento) AS precio FROM contabilidad.declaracion_alumno a
                   WHERE a.id_declaracion = d.id_declaracion AND a.version = d.version) i WHERE ${PENDIENTE}) AS por_confirmar,
         (SELECT COALESCE(SUM(e.efectivo), 0)::numeric(14,2)::text FROM contabilidad.declaracion_cobro d CROSS JOIN LATERAL (${DECLARADO}) e
           WHERE ${PENDIENTE} AND d.id_tutor IS NOT NULL) AS efectivo_por_rendir,
         (SELECT COALESCE(SUM(e.efectivo), 0)::numeric(14,2)::text FROM contabilidad.declaracion_cobro d CROSS JOIN LATERAL (${DECLARADO}) e
           WHERE ${PENDIENTE} AND d.id_inscripcion IS NOT NULL) AS efectivo_de_matriculas,
         (SELECT COALESCE(SUM(saldo), 0)::numeric(14,2)::text FROM contabilidad.partida_abierta WHERE entidad_tipo = 'TUTOR_CXC') AS faltantes_de_tutores,
         (SELECT COALESCE(SUM(saldo), 0)::numeric(14,2)::text FROM contabilidad.partida_abierta WHERE entidad_tipo = 'ESTUDIANTE_CXC') AS deuda_de_alumnos,
         (SELECT COALESCE(SUM(abs(saldo)), 0)::numeric(14,2)::text FROM contabilidad.partida_abierta
           WHERE (entidad_tipo = 'ESTUDIANTE_CXC' AND saldo < 0) OR (entidad_tipo = 'ESTUDIANTE_A_FAVOR' AND saldo > 0)) AS saldo_a_favor_de_alumnos,
         (SELECT json_build_object('paquetes', COUNT(*), 'importe', COALESCE(SUM(precio), 0)::numeric(14,2)::text)
            FROM contabilidad.paquete_alumno WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND id_cobro IS NULL) AS paquetes_por_confirmar,
         (SELECT json_build_object('cobros', COUNT(*), 'importe', COALESCE(SUM(total), 0)::numeric(14,2)::text, 'efectivo', COALESCE(SUM(efectivo), 0)::numeric(14,2)::text,
                   'qr', COALESCE(SUM(qr), 0)::numeric(14,2)::text) FROM contabilidad.cobro_caja WHERE estado IN ('POR_REVISAR', 'OBSERVADO')) AS cobros_por_revisar,
         -- De la deuda de alumnos, lo que ya se cobró o se rebajó y espera el check.
         (SELECT COALESCE(SUM(contabilidad.fn_apartado_partida(id_partida)), 0)::numeric(14,2)::text FROM contabilidad.partida_abierta
           WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND saldo > 0) AS deuda_por_revisar,
         (SELECT COALESCE(SUM(precio - valor_usado), 0)::numeric(14,2)::text FROM contabilidad.paquete_alumno WHERE estado = 'VIGENTE') AS paquetes_por_usar,
         (SELECT COALESCE(SUM(total), 0)::numeric(14,2)::text FROM contabilidad.pago_tutor WHERE numero IS NOT NULL AND estado_pago = 'APROBADO') AS liquidaciones_por_pagar,
         (SELECT json_build_object('declaraciones', COUNT(*), 'efectivo', COALESCE(SUM(d.efectivo_recibido), 0)::numeric(14,2)::text,
                   'qr', COALESCE(SUM(d.qr_recibido), 0)::numeric(14,2)::text) FROM contabilidad.declaracion_cobro d
           WHERE d.estado = 'CONFIRMADA' AND ($1::date IS NULL OR d.fecha_contable >= $1) AND ($2::date IS NULL OR d.fecha_contable <= $2)) AS confirmado`,
      [desde, hasta],
    )) as Fila[];
    return fila;
  }
}
