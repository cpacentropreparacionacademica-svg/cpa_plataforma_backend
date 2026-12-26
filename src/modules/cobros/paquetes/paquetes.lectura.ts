import { Injectable } from '@nestjs/common';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { parametro } from '../../agenda/agenda.errores';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { Db, exigirId, Fila, instante, noEncontrado, nombreDe } from '../cobros.comun';

export interface PaqueteFila {
  id: string;
  numero: string;
  alumno: { id: string; nombre: string };
  nombre: string;
  minutos: number;
  precio: string;
  efectivo: string;
  qr: string;
  debe: string;
  referencia_qr: string | null;
  fecha_venta: string;
  vence: string | null;
  estado: 'VIGENTE' | 'AGOTADO' | 'VENCIDO' | 'ANULADO';
  reservados: number;
  usados: number;
  vencidos: number;
  disponibles: number;
  /** Lo que todavía no se convirtió en ingreso. */
  por_usar: string;
  numero_asiento: string | null;
  id_asiento: string;
}

const LIBRES = '(p.minutos - p.reservados - p.usados - p.vencidos)';
/** Un paquete con horas reservadas no está agotado: la clase todavía puede observarse. */
const ESTADO = `CASE WHEN p.estado = 'ANULADO' THEN 'ANULADO' WHEN p.usados + p.vencidos = p.minutos THEN 'AGOTADO'
                     WHEN p.vence < ${AHORA}::date THEN 'VENCIDO' ELSE 'VIGENTE' END`;
const DESDE = `contabilidad.paquete_alumno p JOIN persona.persona alumno ON alumno.id_persona = p.id_estudiante
  LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = p.id_transaccion`;
const COLUMNAS = `p.id_paquete_alumno::text AS id, p.numero, json_build_object('id', p.id_estudiante::text, 'nombre', ${nombreDe('alumno')}) AS alumno,
  p.nombre, p.minutos, p.precio::text, p.efectivo::text, p.qr::text, p.debe::text, p.referencia_qr, p.fecha_venta::text, p.vence::text,
  ${ESTADO} AS estado, p.reservados, p.usados, p.vencidos,
  CASE WHEN ${ESTADO} = 'VIGENTE' THEN ${LIBRES} ELSE 0 END AS disponibles,
  CASE WHEN p.estado = 'ANULADO' THEN 0::numeric(12,2) ELSE p.precio - p.valor_usado END::text AS por_usar,
  n.numero AS numero_asiento, p.id_transaccion::text AS id_asiento, p.observacion`;

const ESTADOS = ['VIGENTE', 'AGOTADO', 'VENCIDO', 'ANULADO'];

@Injectable()
export class PaquetesLectura {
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
        `SELECT COUNT(*)::int AS total, COALESCE(SUM(${LIBRES}) FILTER (WHERE ${ESTADO} = 'VIGENTE'), 0)::int AS minutos_disponibles,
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
    return { total, totales, paquetes };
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
  async conKardex(db: Db, id: string) {
    const paquete = await this.uno(db, id);
    const kardex = (await db.query(
      `SELECT k.id_movimiento::text AS id, k.tipo, k.fecha::text, ${instante('k.momento')} AS momento, k.minutos, k.valor::text, k.motivo,
              SUM(CASE k.tipo WHEN 'COMPRA' THEN k.minutos WHEN 'CONSUMO' THEN -k.minutos WHEN 'VENCIMIENTO' THEN -k.minutos
                              WHEN 'ANULACION' THEN -k.minutos WHEN 'DEVOLUCION' THEN k.minutos WHEN 'REACTIVACION' THEN k.minutos ELSE 0 END)
                OVER (ORDER BY k.id_movimiento)::int AS saldo_minutos,
              SUM(CASE k.tipo WHEN 'RESERVA' THEN k.minutos WHEN 'LIBERACION' THEN -k.minutos WHEN 'CONSUMO' THEN -k.minutos
                              WHEN 'DEVOLUCION' THEN k.minutos ELSE 0 END) OVER (ORDER BY k.id_movimiento)::int AS reservados,
              d.numero AS declaracion, c.numero AS clase, n.numero AS numero_asiento, ${nombreDe('p')} AS por
         FROM contabilidad.paquete_movimiento k
         LEFT JOIN contabilidad.declaracion_cobro d USING (id_declaracion)
         LEFT JOIN servicios_educativos.cita c USING (id_cita)
         LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = k.id_transaccion
         LEFT JOIN persona.persona p ON p.id_persona = k.id_usuario
        WHERE k.id_paquete_alumno = $1 ORDER BY k.id_movimiento`,
      [id],
    )) as Fila[];
    return { ...paquete, kardex };
  }
}
