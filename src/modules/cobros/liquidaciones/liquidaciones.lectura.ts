import { Injectable } from '@nestjs/common';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { parametro } from '../../agenda/agenda.errores';
import { CORRECCION_FIN, Db, exigirId, Fila, instante, noEncontrado, nombreDe } from '../cobros.comun';

export interface Renglon {
  id_cita: string | null;
  id_clase: string | null;
  numero_clase: string | null;
  concepto: 'CLASE' | 'FALTA' | 'CANCELACION_TARDIA';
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
  SELECT v.id_cita::text, v.id_clase::text, c.numero AS numero_clase, v.concepto, v.hora_llegada::date::text AS fecha,
         v.segundos, v.tarifa_hora_actual::text AS tarifa_hora, v.importe::text,
         COALESCE(c.fin_sin_confirmar, false) AS fin_sin_confirmar, ${CORRECCION_FIN}, v.id_cita IS NOT NULL AS con_calendario
    FROM contabilidad.v_pendientes_pago_tutor v LEFT JOIN servicios_educativos.cita c USING (id_cita)
   WHERE v.id_tutor = $1 AND v.hora_llegada::date BETWEEN $2 AND $3
     AND CASE WHEN v.id_cita IS NULL THEN v.segundos > 0 ELSE v.confirmada END
   ORDER BY 5, 2`;

const COLUMNAS = `p.id_pago_tutor::text AS id, p.numero, p.version_registro AS version_fila,
  json_build_object('id', p.id_tutor::text, 'nombre', ${nombreDe('per')}) AS tutor, p.estado_pago AS estado,
  p.periodo_inicio::date::text AS desde, p.periodo_fin::date::text AS hasta, p.subtotal::numeric(12,2)::text, p.ajustes::numeric(12,2)::text AS ajuste,
  p.motivo_ajuste, p.total::numeric(12,2)::text, p.descuento_faltantes::text, (p.total - p.descuento_faltantes)::numeric(12,2)::text AS a_entregar,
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
        `SELECT d.id_cita::text, d.id_clase::text, c.numero AS numero_clase, d.concepto,
                COALESCE(k.hora_llegada, c.inicio)::date::text AS fecha, d.segundos, d.tarifa_hora_aplicada::text AS tarifa_hora,
                d.importe::text, COALESCE(c.fin_sin_confirmar, false) AS fin_sin_confirmar, ${CORRECCION_FIN},
                to_char(k.hora_llegada, 'HH24:MI:SS') AS hora_inicio_real, to_char(k.hora_salida, 'HH24:MI:SS') AS hora_fin_real
           FROM contabilidad.pago_tutor_detalle d
           LEFT JOIN servicios_educativos.cita c USING (id_cita)
           LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = d.id_clase
          WHERE d.id_pago_tutor = $1 ORDER BY 5, d.id_pago_tutor_detalle`,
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

  private historial(db: Db, id: string): Promise<Fila[]> {
    return db.query(
      `SELECT x.paso, x.momento, x.fecha, ${nombreDe('per')} AS por FROM contabilidad.pago_tutor p
        CROSS JOIN LATERAL (VALUES (1, 'PREPARADA', ${instante("p.fecha_registro AT TIME ZONE 'America/La_Paz'")}, p.fecha_registro::date::text, p.id_usuario_creador),
          (2, 'APROBADA', ${instante("p.fecha_aprobacion AT TIME ZONE 'America/La_Paz'")}, p.fecha_aprobacion::date::text, p.id_usuario_aprobacion),
          (3, 'PAGADA', ${instante("COALESCE(p.pagado_en, p.fecha_pago) AT TIME ZONE 'America/La_Paz'")}, p.fecha_pago::date::text, p.id_usuario_pago)) AS x(orden, paso, momento, fecha, persona)
        LEFT JOIN persona.persona per ON per.id_persona = x.persona
        WHERE p.id_pago_tutor = $1 AND x.momento IS NOT NULL ORDER BY x.orden`,
      [id],
    ) as Promise<Fila[]>;
  }
}
