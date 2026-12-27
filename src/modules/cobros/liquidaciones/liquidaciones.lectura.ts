import { Injectable } from '@nestjs/common';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { parametro } from '../../agenda/agenda.errores';
import { CORRECCION_FIN, Db, exigirId, Fila, instante, noEncontrado, nombreDe } from '../cobros.comun';

export interface Renglon {
  id_cita: string | null;
  id_clase: string | null;
  numero_clase: string | null;
  /** Solo en una sesión de curso. */
  id_clase_curso: string | null;
  curso: string | null;
  concepto: 'CLASE' | 'FALTA' | 'CANCELACION_TARDIA' | 'CURSO';
  fecha: string;
  segundos: number | null;
  tarifa_hora: string;
  importe: string;
  fin_sin_confirmar: boolean;
  correccion_fin: { hora_anotada: string; motivo: string } | null;
}

export interface LiquidacionFila {
  id: string;
  numero: string | null;
  version_fila: number;
  tutor: { id: string; nombre: string };
  estado: 'BORRADOR' | 'APROBADO' | 'PAGADO' | 'ANULADO';
  desde: string;
  hasta: string | null;
  subtotal: string;
  ajuste: string;
  /** Por qué se anuló, si lo hizo el sistema. */
  motivo_anulacion: string | null;
  total: string;
  descuento_faltantes: string;
  id_transaccion_devengo: string | null;
  id_transaccion_pago: string | null;
}

/**
 * Lo que se le debe pagar y todavía no está en otra liquidación, con la tarifa que se congeló al
 * agendar y en el día en que la clase empezó de verdad. Con calendario, solo lo que contabilidad ya confirmó: hasta entonces puede observarse.
 */
const PENDIENTES = `
  SELECT v.id_cita::text, v.id_clase::text, v.id_clase_curso::text, cv.nombre_version AS curso, c.numero AS numero_clase, v.concepto, v.hora_llegada::date::text AS fecha,
         v.segundos, v.tarifa_hora_actual::text AS tarifa_hora, v.importe::text,
         COALESCE(c.fin_sin_confirmar, false) AS fin_sin_confirmar, ${CORRECCION_FIN}, num_nonnulls(v.id_cita, v.id_clase_curso) > 0 AS con_calendario
    FROM contabilidad.v_pendientes_pago_tutor v LEFT JOIN servicios_educativos.cita c USING (id_cita)
    LEFT JOIN servicios_educativos.clase_curso k ON k.id_clase_curso = v.id_clase_curso
    LEFT JOIN servicios_educativos.curso_version cv ON cv.id_curso_version = k.id_curso_version
   WHERE v.id_tutor = $1 AND v.hora_llegada::date BETWEEN $2 AND $3
     AND COALESCE(v.confirmada, v.segundos > 0)
   ORDER BY v.hora_llegada, v.id_clase, v.id_clase_curso`;

const COLUMNAS = `p.id_pago_tutor::text AS id, p.numero, p.version_registro AS version_fila,
  json_build_object('id', p.id_tutor::text, 'nombre', ${nombreDe('per')}) AS tutor, p.estado_pago AS estado,
  p.periodo_inicio::date::text AS desde, p.periodo_fin::date::text AS hasta, p.subtotal::numeric(12,2)::text, p.ajustes::numeric(12,2)::text AS ajuste,
  p.motivo_ajuste, CASE p.estado_pago WHEN 'ANULADO' THEN p.observacion END AS motivo_anulacion, p.total::numeric(12,2)::text, p.descuento_faltantes::text, (p.total - p.descuento_faltantes)::numeric(12,2)::text AS a_entregar,
  p.medio_pago, p.referencia_pago AS referencia, p.fecha_aprobacion::date::text, p.fecha_pago::date::text,
  p.id_transaccion_devengo::text, p.id_transaccion_pago::text,
  (SELECT n.numero FROM contabilidad.asiento_numero n WHERE n.id_transaccion = p.id_transaccion_devengo) AS asiento_devengo,
  (SELECT n.numero FROM contabilidad.asiento_numero n WHERE n.id_transaccion = p.id_transaccion_pago) AS asiento_pago`;
const DESDE = `contabilidad.pago_tutor p JOIN persona.persona_tutor t USING (id_tutor) JOIN persona.persona per ON per.id_persona = t.id_persona`;
const ESTADOS = ['BORRADOR', 'APROBADO', 'PAGADO', 'ANULADO'];

@Injectable()
export class LiquidacionesLectura {
  async pendientes(db: Db, idTutor: string, desde: string, hasta: string) {
    return (await db.query(PENDIENTES, [idTutor, desde, hasta])) as Array<Renglon & { con_calendario: boolean }>;
  }

  /** Clases del periodo que todavía no entran porque contabilidad no las confirmó. */
  async sinConfirmar(db: Db, idTutor: string, desde: string, hasta: string): Promise<number> {
    const [{ n }] = (await db.query(
      `SELECT COUNT(*)::int AS n FROM contabilidad.declaracion_cobro
        WHERE id_tutor = $1 AND fecha BETWEEN $2 AND $3 AND estado IN ('POR_CONFIRMAR', 'OBSERVADA')`,
      [idTutor, desde, hasta],
    )) as Array<{ n: number }>;
    return n;
  }

  async listar(db: Db, query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const partes = ['true'];
    const valores: unknown[] = [];
    const agregar = (sql: string, valor: unknown) => {
      valores.push(valor);
      partes.push(sql.replace('$?', `$${valores.length}`));
    };
    for (const [nombre, valor] of Object.entries(query)) {
      if (['page', 'limit', 'offset'].includes(nombre) || valor === '') continue;
      const texto = String(valor);
      if (nombre === 'estado' && texto.split(',').every((uno) => ESTADOS.includes(uno))) {
        agregar('p.estado_pago = ANY ($?::text[])', texto.split(','));
      } else if (nombre === 'id_tutor' && /^[1-9]\d{0,17}$/.test(texto)) agregar('p.id_tutor = $?', texto);
      else if (nombre === 'desde')
        agregar('COALESCE(p.periodo_fin, p.periodo_inicio)::date >= $?::date', exigirFecha(texto, nombre));
      else if (nombre === 'hasta') agregar('p.periodo_inicio::date <= $?::date', exigirFecha(texto, nombre));
      else throw parametro(nombre.slice(0, 40), `El filtro ${nombre.slice(0, 40)} no es válido aquí.`);
    }
    const donde = partes.join(' AND ');
    const [[totales], liquidaciones] = (await Promise.all([
      db.query(
        `SELECT COUNT(*)::int AS total, COALESCE(SUM(p.total) FILTER (WHERE p.estado_pago = 'APROBADO'), 0)::numeric(14,2)::text AS por_pagar,
                COALESCE(SUM(p.total) FILTER (WHERE p.estado_pago = 'PAGADO'), 0)::numeric(14,2)::text AS pagado FROM ${DESDE} WHERE ${donde}`,
        valores,
      ),
      db.query(
        `SELECT ${COLUMNAS} FROM ${DESDE} WHERE ${donde} ORDER BY p.periodo_inicio DESC, p.id_pago_tutor DESC LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Fila[], LiquidacionFila[]];
    const { total, ...sumas } = totales;
    return { total, totales: sumas, liquidaciones };
  }

  async fila(db: Db, id: string): Promise<LiquidacionFila> {
    const que = 'No se encontró la liquidación.';
    const [fila] = (await db.query(`SELECT ${COLUMNAS} FROM ${DESDE} WHERE p.id_pago_tutor = $1`, [
      exigirId(id, que),
    ])) as LiquidacionFila[];
    if (!fila) throw noEncontrado(que);
    return fila;
  }

  async una(db: Db, id: string) {
    const fila = await this.fila(db, id);
    const [clases, faltantes] = await Promise.all([
      db.query(
        `SELECT d.id_cita::text, d.id_clase::text, d.id_clase_curso::text, cv.nombre_version AS curso, c.numero AS numero_clase, d.concepto,
                COALESCE(k.hora_llegada, c.inicio, kc.fecha)::date::text AS fecha, d.segundos, d.tarifa_hora_aplicada::text AS tarifa_hora,
                d.importe::text, COALESCE(c.fin_sin_confirmar, false) AS fin_sin_confirmar, ${CORRECCION_FIN},
                COALESCE(to_char(k.hora_llegada, 'HH24:MI:SS'), kc.hora_inicio_real::text) AS hora_inicio_real,
                COALESCE(to_char(k.hora_salida, 'HH24:MI:SS'), kc.hora_fin_real::text) AS hora_fin_real
           FROM contabilidad.pago_tutor_detalle d
           LEFT JOIN servicios_educativos.cita c USING (id_cita)
           LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = d.id_clase
           LEFT JOIN servicios_educativos.clase_curso kc ON kc.id_clase_curso = d.id_clase_curso
           LEFT JOIN servicios_educativos.curso_version cv ON cv.id_curso_version = kc.id_curso_version
          WHERE d.id_pago_tutor = $1 ORDER BY 7, d.id_pago_tutor_detalle`,
        [id],
      ) as Promise<Renglon[]>,
      this.faltantes(db, fila.tutor.id),
    ]);
    const { id_transaccion_devengo, id_transaccion_pago, ...liquidacion } = fila;
    return {
      ...liquidacion,
      id_asiento_devengo: id_transaccion_devengo,
      id_asiento_pago: id_transaccion_pago,
      /** Lo que se podría descontar al pagar. */
      faltantes_pendientes: faltantes,
      historial: await this.historial(db, id),
      clases,
    };
  }

  /** Efectivo que declaró y no entregó, todavía pendiente. */
  async faltantes(db: Db, idTutor: string): Promise<string> {
    const [{ saldo }] = (await db.query(
      `SELECT GREATEST(COALESCE(SUM(saldo), 0), 0)::numeric(12,2)::text AS saldo FROM contabilidad.partida_abierta
        WHERE entidad_tipo = 'TUTOR_CXC' AND id_tutor = $1`,
      [idTutor],
    )) as Array<{ saldo: string }>;
    return saldo;
  }

  /** Pagar y anular pueden repetirse: cada vez queda en su asiento. Lo demás ocurre una sola vez. */
  private historial(db: Db, id: string): Promise<Fila[]> {
    const local = (columna: string) => instante(`${columna} AT TIME ZONE 'America/La_Paz'`);
    return db.query(
      `SELECT x.paso, x.momento, x.fecha, NULLIF(${nombreDe('per')}, '') AS por FROM contabilidad.pago_tutor p
        CROSS JOIN LATERAL (
          SELECT 1 AS orden, NULL::bigint AS asiento, 'PREPARADA' AS paso, ${local('p.fecha_registro')} AS momento,
                 p.fecha_registro::date::text AS fecha, p.id_usuario_creador AS persona
          UNION ALL SELECT 2, NULL, 'APROBADA', ${local('p.fecha_aprobacion')}, p.fecha_aprobacion::date::text, p.id_usuario_aprobacion
          UNION ALL SELECT 3, t.id_transaccion, 'PAGADA',
                 CASE WHEN t.id_transaccion = p.id_transaccion_pago THEN ${local('COALESCE(p.pagado_en, p.fecha_pago)')} ELSE ${instante('t.fecha_registro')} END,
                 t.fecha_transaccion::text, t.id_usuario_creador
            FROM contabilidad.transaccion t WHERE t.id_pago_tutor = p.id_pago_tutor AND t.sub_tipo_transaccion = 'PAGO_TUTOR'
          UNION ALL SELECT 3, r.id_transaccion, 'ANULADA', ${instante('r.fecha_registro')}, r.fecha_transaccion::text, r.id_usuario_creador
            FROM contabilidad.transaccion t JOIN contabilidad.transaccion r ON r.id_transaccion_revertida = t.id_transaccion
           WHERE t.id_pago_tutor = p.id_pago_tutor AND t.sub_tipo_transaccion IN ('DEVENGO_TUTOR', 'PAGO_TUTOR')
          -- Un pago anterior a las liquidaciones no tiene asiento, y un borrador se descarta sin él.
          UNION ALL SELECT 4, NULL, 'PAGADA', ${local('p.fecha_pago')}, p.fecha_pago::date::text, p.id_usuario_pago WHERE p.id_transaccion_pago IS NULL
          UNION ALL SELECT 5, NULL, 'ANULADA', ${local('p.fecha_modificacion')}, p.fecha_modificacion::date::text, p.id_usuario_modificacion
           WHERE p.estado_pago = 'ANULADO' AND p.id_transaccion_devengo IS NULL AND COALESCE(p.id_usuario_modificacion::text, p.observacion) IS NOT NULL) x
        LEFT JOIN persona.persona per ON per.id_persona = x.persona
        WHERE p.id_pago_tutor = $1 AND x.momento IS NOT NULL ORDER BY x.orden, x.asiento`,
      [id],
    ) as Promise<Fila[]>;
  }
}
