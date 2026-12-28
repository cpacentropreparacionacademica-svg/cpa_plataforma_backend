import { Injectable } from '@nestjs/common';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { parametro } from '../../agenda/agenda.errores';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { Db, exigirId, Fila, instante, noEncontrado, nombreDe } from '../cobros.comun';
import { comprobantes, enBanco } from '../por-revisar/en-banco';
import { previstos } from '../horas-a-favor/respaldo';
import { accionesDePaquete, exigirSuyo, SesionPaquetes } from './sesion-paquetes';

export interface PaqueteFila {
  id: string;
  numero: string;
  version_fila: number;
  alumno: { id: string; nombre: string };
  nombre: string;
  minutos: number;
  precio: string;
  efectivo: string;
  qr: string;
  debe: string;
  /** Lo que se pagó por encima del precio y quedará a favor del alumno al confirmar. */
  queda_a_favor: string;
  /** El cobro de caja que lo vendió: su dinero y su revisión están ahí. */
  cobro: { id: string; numero: string } | null;
  referencia_qr: string | null;
  fecha_venta: string;
  vence: string | null;
  estado: 'POR_CONFIRMAR' | 'OBSERVADO' | 'VIGENTE' | 'AGOTADO' | 'VENCIDO' | 'ANULADO';
  motivo_observado: string | null;
  vendido: { por: string; nombre: string; id_tienda: string | null; tienda: string | null };
  confirmado: { por: string; en: string; fecha_contable: string } | null;
  /** Quienes no pueden confirmarlo: lo vendieron o corrigieron. */
  vendedores: string[];
  reservados: number;
  usados: number;
  vencidos: number;
  /** De los que ya no están, los que pasaron a saldo a favor en vez de vencer. */
  a_favor: number;
  /** El pedido de pasar sus horas a saldo a favor que espera el check. */
  horas_a_favor: { id: string; numero: string } | null;
  disponibles: number;
  /** Lo que todavía no se convirtió en ingreso. Antes de confirmar no hay nada en los libros. */
  por_usar: string;
  numero_asiento: string | null;
  id_asiento: string | null;
}

const LIBRES = '(p.minutos - p.reservados - p.usados - p.vencidos)';
/** Un paquete con horas reservadas no está agotado: la clase todavía puede observarse. */
const ESTADO = `CASE WHEN p.estado <> 'VIGENTE' THEN p.estado WHEN p.usados + p.vencidos = p.minutos THEN 'AGOTADO'
                     WHEN p.vence < ${AHORA}::date THEN 'VENCIDO' ELSE 'VIGENTE' END`;
/** Los mismos con los que se puede cerrar una clase hoy. */
const SIRVE_HOY = `(p.estado IN ('VIGENTE', 'POR_CONFIRMAR') AND COALESCE(p.vence, 'infinity') >= ${AHORA}::date)`;
const DESDE = `contabilidad.paquete_alumno p JOIN persona.persona alumno ON alumno.id_persona = p.id_estudiante
  LEFT JOIN persona.persona vendedor ON vendedor.id_persona = p.id_usuario_creador
  LEFT JOIN persona.persona revisor ON revisor.id_persona = p.confirmado_por
  LEFT JOIN infraestructura.tienda ti ON ti.id_tienda = p.id_tienda
  LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = p.id_transaccion`;
const COLUMNAS = `p.id_paquete_alumno::text AS id, p.numero, p.version_registro AS version_fila,
  (SELECT json_build_object('id', cb.id_cobro::text, 'numero', cb.numero) FROM contabilidad.cobro_caja cb WHERE cb.id_cobro = p.id_cobro) AS cobro,
  json_build_object('id', p.id_estudiante::text, 'nombre', ${nombreDe('alumno')}) AS alumno,
  p.nombre, p.minutos, p.precio::text, p.efectivo::text, p.qr::text, p.debe::text, p.queda_a_favor::text, p.referencia_qr, p.fecha_venta::text, p.vence::text,
  ${ESTADO} AS estado, p.reservados, p.usados, p.vencidos,
  (SELECT COALESCE(SUM(h.minutos), 0)::int FROM contabilidad.horas_a_favor h WHERE h.id_paquete_alumno = p.id_paquete_alumno AND h.estado = 'APROBADO') AS a_favor,
  (SELECT json_build_object('id', h.id_horas_a_favor::text, 'numero', h.numero) FROM contabilidad.horas_a_favor h
    WHERE h.id_paquete_alumno = p.id_paquete_alumno AND h.estado = 'PROPUESTO') AS horas_a_favor,
  p.motivo_observado,
  json_build_object('por', p.id_usuario_creador::text, 'nombre', ${nombreDe('vendedor')}, 'id_tienda', p.id_tienda::text, 'tienda', ti.nombre) AS vendido,
  CASE WHEN p.confirmado_por IS NOT NULL THEN json_build_object('por', ${nombreDe('revisor')}, 'en', ${instante('p.confirmado_en')},
    'fecha_contable', p.fecha_contable::text) END AS confirmado,
  ARRAY(SELECT p.id_usuario_creador::text UNION SELECT k.id_usuario::text FROM contabilidad.paquete_movimiento k
         WHERE k.id_paquete_alumno = p.id_paquete_alumno AND k.tipo = 'CORRECCION') AS vendedores,
  CASE WHEN ${SIRVE_HOY} THEN ${LIBRES} ELSE 0 END AS disponibles,
  CASE WHEN p.estado = 'VIGENTE' THEN p.precio - p.valor_usado ELSE 0::numeric(12,2) END::text AS por_usar,
  n.numero AS numero_asiento, p.id_transaccion::text AS id_asiento, p.observacion`;

const ESTADOS = ['POR_CONFIRMAR', 'OBSERVADO', 'VIGENTE', 'AGOTADO', 'VENCIDO', 'ANULADO'];

@Injectable()
export class PaquetesLectura {
  /** Lo que se puede vender, con la fecha en que vencería hoy. */
  async catalogo(db: Db) {
    return (await db.query(
      `SELECT c.id_paquete::text AS id, c.nombre_paquete AS nombre, c.cantidad_horas_paquete * 60 AS minutos, c.precio_paquete::text AS precio,
              CASE WHEN v.dias > 0 THEN (${AHORA}::date + v.dias)::text END AS vence
         FROM servicios_educativos.paquetes_producto_educativo c
         CROSS JOIN LATERAL (SELECT COALESCE(c.vigencia_dias, (
           SELECT r.vigencia_paquete_dias FROM servicios_educativos.agenda_regla r
            WHERE r.vigente_desde <= ${AHORA}::date AND lower(r.estado_registro) = 'activo' ORDER BY r.vigente_desde DESC LIMIT 1), 0) AS dias) v
        WHERE c.estado_registro IS NOT FALSE AND c.precio_paquete > 0 ORDER BY c.cantidad_horas_paquete, c.precio_paquete, c.id_paquete`,
    )) as Fila[];
  }

  async listar(db: Db, sesion: SesionPaquetes, query: Record<string, unknown>) {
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
        agregar(`${ESTADO} = ANY ($?::text[])`, texto.split(','));
      } else if (nombre === 'id_estudiante' && /^[1-9]\d{0,17}$/.test(texto)) agregar('p.id_estudiante = $?', texto);
      else if (nombre === 'vence_en_dias' && /^\d{1,4}$/.test(texto)) {
        agregar(`p.vence BETWEEN ${AHORA}::date AND ${AHORA}::date + $?::int`, texto);
      } else if (nombre === 'search')
        agregar(`strpos(${sinTildes(nombreDe('alumno'))}, ${sinTildes('$?')}) > 0`, texto.slice(0, 80));
      else throw parametro(nombre.slice(0, 40), `El filtro ${nombre.slice(0, 40)} no es válido aquí.`);
    }
    const donde = partes.join(' AND ');
    const [[resumen], paquetes] = (await Promise.all([
      db.query(
        `SELECT COUNT(*)::int AS total, COALESCE(SUM(${LIBRES}) FILTER (WHERE ${SIRVE_HOY}), 0)::int AS minutos_disponibles,
                COUNT(*) FILTER (WHERE p.estado IN ('POR_CONFIRMAR', 'OBSERVADO'))::int AS por_confirmar,
                COALESCE(SUM(p.precio - p.valor_usado) FILTER (WHERE p.estado = 'VIGENTE'), 0)::numeric(14,2)::text AS por_usar
           FROM ${DESDE} WHERE ${donde}`,
        valores,
      ),
      db.query(
        `SELECT ${COLUMNAS} FROM ${DESDE} WHERE ${donde} ORDER BY p.fecha_venta DESC, p.id_paquete_alumno DESC LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Array<{ total: number; minutos_disponibles: number; por_usar: string }>, PaqueteFila[]];
    const { total, ...totales } = resumen;
    return { total, totales, paquetes: await this.vistas(db, sesion, paquetes) };
  }

  async uno(db: Db, id: string): Promise<PaqueteFila> {
    const que = 'No se encontró el paquete.';
    const [fila] = (await db.query(`SELECT ${COLUMNAS} FROM ${DESDE} WHERE p.id_paquete_alumno = $1`, [
      exigirId(id, que),
    ])) as PaqueteFila[];
    if (!fila) throw noEncontrado(que);
    return fila;
  }

  /** Cada movimiento con el saldo que dejó. El saldo no descuenta lo reservado: eso va aparte. */
  async conKardex(db: Db, sesion: SesionPaquetes, id: string) {
    const fila = await this.uno(db, id);
    exigirSuyo(sesion, fila);
    const kardex = (await db.query(
      `SELECT k.id_movimiento::text AS id, CASE WHEN h.numero IS NOT NULL THEN 'A_FAVOR' ELSE k.tipo END AS tipo, k.fecha::text, ${instante('k.momento')} AS momento, k.minutos, k.valor::text, k.motivo,
              SUM(CASE k.tipo WHEN 'COMPRA' THEN k.minutos WHEN 'CONSUMO' THEN -k.minutos WHEN 'VENCIMIENTO' THEN -k.minutos
                              WHEN 'ANULACION' THEN -k.minutos WHEN 'DEVOLUCION' THEN k.minutos WHEN 'REACTIVACION' THEN k.minutos ELSE 0 END)
                OVER (ORDER BY k.id_movimiento)::int AS saldo_minutos,
              SUM(CASE k.tipo WHEN 'RESERVA' THEN k.minutos WHEN 'LIBERACION' THEN -k.minutos WHEN 'CONSUMO' THEN -k.minutos
                              WHEN 'DEVOLUCION' THEN k.minutos ELSE 0 END) OVER (ORDER BY k.id_movimiento)::int AS reservados,
              d.numero AS declaracion, c.numero AS clase, n.numero AS numero_asiento, ${nombreDe('p')} AS por
         FROM contabilidad.paquete_movimiento k
         LEFT JOIN contabilidad.declaracion_cobro d USING (id_declaracion)
         LEFT JOIN servicios_educativos.cita c USING (id_cita)
         LEFT JOIN contabilidad.horas_a_favor h ON h.id_transaccion = k.id_transaccion
         LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = k.id_transaccion
         LEFT JOIN persona.persona p ON p.id_persona = k.id_usuario
        WHERE k.id_paquete_alumno = $1 ORDER BY k.id_movimiento`,
      [id],
    )) as Fila[];
    const [vista] = await this.vistas(db, sesion, [fila]);
    // Qué quedaría a su favor si pasara las horas que le quedan. Nulo si no puede.
    const previsto = vista.acciones.includes('PASAR_A_FAVOR')
      ? ((await previstos(db, { paquete: id }, sesion.confirma)).get(id) ?? null)
      : null;
    return { ...vista, previsto, kardex };
  }

  private async vistas(db: Db, sesion: SesionPaquetes, filas: PaqueteFila[]) {
    const banco = await enBanco(
      db,
      filas.map((fila) => ({ fecha: fila.fecha_venta, referencias: comprobantes([fila]) })),
    );
    return filas.map((fila, i) => {
      const { vendedores: _reservado, ...paquete } = fila;
      const vencidos = fila.vencidos - fila.a_favor;
      return { ...paquete, vencidos, en_banco: banco[i], acciones: accionesDePaquete(sesion, fila, banco[i]) };
    });
  }
}
