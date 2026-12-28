import type { Db } from '../cobros.comun';

/** De dónde salió una línea de la cuenta del alumno. */
interface Linea {
  id_movimiento: string;
  id_partida: string | null;
  documento_anulado: boolean;
  /** Está en su saldo a favor, no en lo que debe. */
  a_favor: boolean;
  suma: boolean;
  /** El renglón del cobro que la originó. */
  tipo: string | null;
  clase: string | null;
  concepto: string | null;
  desde: string | null;
  fecha: string;
  origen:
    | 'COBRO'
    | 'REBAJA'
    | 'CASTIGO'
    | 'RECIBO'
    | 'DEVOLUCION'
    | 'PAQUETE'
    | 'CLASE'
    | 'CANCELADA'
    | 'MATRICULA'
    | null;
  /** La materia, el curso o el paquete. */
  de: string | null;
  con_rebaja: boolean;
}

const LINEAS = `SELECT m.id_movimiento::text, p.id_partida::text, t.id_transaccion_revertida IS NOT NULL AS documento_anulado,
       COALESCE(a.a_favor, false) AS a_favor, m.debe > 0 AS suma, k.tipo, k.clase_cargo AS clase, k.concepto, k.desde::text, t.fecha_transaccion::text AS fecha,
       CASE WHEN c.id_cobro IS NOT NULL THEN 'COBRO' WHEN d.id_declaracion IS NOT NULL THEN CASE d.origen WHEN 'MATRICULA' THEN 'MATRICULA' WHEN 'CANCELACION_TARDIA' THEN 'CANCELADA' ELSE 'CLASE' END
            WHEN EXISTS (SELECT 1 FROM contabilidad.rebaja_deuda b WHERE b.id_transaccion = m.id_transaccion) THEN 'REBAJA'
            WHEN EXISTS (SELECT 1 FROM contabilidad.castigo_deuda g WHERE g.id_transaccion = m.id_transaccion) THEN 'CASTIGO'
            WHEN EXISTS (SELECT 1 FROM contabilidad.recibo_cobro r WHERE r.id_transaccion = m.id_transaccion) THEN 'RECIBO'
            WHEN EXISTS (SELECT 1 FROM contabilidad.devolucion_saldo v WHERE v.id_transaccion = m.id_transaccion) THEN 'DEVOLUCION'
            WHEN q.nombre IS NOT NULL THEN 'PAQUETE' END AS origen,
       COALESCE(q.nombre, d.de) AS de, c.id_cobro IS NOT NULL AND EXISTS (SELECT 1 FROM contabilidad.rebaja_deuda b WHERE b.id_transaccion = m.id_transaccion) AS con_rebaja
  FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.transaccion t USING (id_transaccion)
  LEFT JOIN contabilidad.partida_abierta p ON p.id_movimiento = m.id_movimiento LEFT JOIN contabilidad.v_deuda_de_cobro k ON k.id_partida = p.id_partida
  LEFT JOIN contabilidad.cobro_caja c ON c.id_transaccion = m.id_transaccion
  LEFT JOIN LATERAL (SELECT bool_or(z.entidad_tipo = 'ESTUDIANTE_A_FAVOR') AS a_favor FROM contabilidad.cuenta_asignacion z WHERE z.id_cuenta = m.id_cuenta) a ON true
  LEFT JOIN LATERAL (SELECT y.nombre FROM contabilidad.paquete_alumno y WHERE y.id_transaccion = m.id_transaccion AND y.id_cobro IS NULL LIMIT 1) q ON true
  LEFT JOIN LATERAL (SELECT x.id_declaracion, x.origen, COALESCE(cv.nombre_version, mt.nombre) AS de FROM contabilidad.declaracion_evento v JOIN contabilidad.declaracion_cobro x USING (id_declaracion)
                       LEFT JOIN servicios_educativos.cita ci USING (id_cita) LEFT JOIN servicios_educativos.materia_tree mt ON mt.id_tree = ci.id_materia_tree
                       LEFT JOIN servicios_educativos.inscripcion_curso ic ON ic.id_inscripcion = x.id_inscripcion LEFT JOIN servicios_educativos.curso_version cv USING (id_curso_version)
                      WHERE v.id_transaccion = m.id_transaccion AND v.tipo = 'CONFIRMADA' LIMIT 1) d ON true
 WHERE m.id_movimiento = ANY ($1::bigint[]) OR p.id_partida = ANY ($2::bigint[])`;

const dia = (fecha: string) => fecha.split('-').reverse().join('/');
const con = (que: string, detalle: string | null, une = ': ') => (detalle ? `${que}${une}${detalle}` : que);

/** Algo que se llevó o que ya debía. Una deuda anterior dice desde cuándo, si se sabe. */
export function queSeDebe(
  { tipo, clase, concepto, desde }: Pick<Linea, 'tipo' | 'clase' | 'concepto' | 'desde'>,
  fecha: string,
): string {
  if (clase === 'ANTERIOR') {
    return `${con('Deuda anterior', concepto)}${desde && desde !== fecha ? `, del ${dia(desde)}` : ''}`;
  }
  if (tipo === 'PAQUETE') return con('Paquete de horas', concepto);
  return tipo === 'PRODUCTO' ? con('Compra', concepto) : (concepto ?? 'Otro cobro');
}

/**
 * Lo que lee la familia. Se escribe a partir del documento, nunca de la glosa: ahí van motivos de
 * anulación y notas de contabilidad. Una rebaja dice que lo es, sin su motivo; un castigo es un ajuste.
 */
function decir(linea: Linea): string {
  const { origen, de, fecha, suma } = linea;
  if (linea.documento_anulado) return 'Se anuló este documento';
  if (origen === 'DEVOLUCION') return 'Devolución de su saldo a favor';
  if (origen === 'REBAJA') return 'Rebaja';
  if (origen === 'CASTIGO') return 'Ajuste de su deuda';
  if (!origen) return 'Ajuste de su cuenta';
  if (linea.a_favor) return suma ? 'Uso de su saldo a favor' : 'Pago por adelantado';
  if (!suma) return linea.con_rebaja ? 'Pago recibido y rebaja' : 'Pago recibido';
  if (linea.tipo) return queSeDebe(linea, fecha);
  if (origen === 'PAQUETE') return con('Paquete de horas', de);
  if (origen === 'MATRICULA') return con('Matrícula', de);
  if (origen === 'CLASE') return `${con('Clase', de, ' de ')} del ${dia(fecha)}`;
  if (origen === 'CANCELADA') return `${con('Clase cancelada', de, ' de ')} del ${dia(fecha)}`;
  return 'Uso de su saldo a favor';
}

/** El texto de cada movimiento y de cada deuda, por su id. */
export async function enPalabras(db: Db, movimientos: string[], partidas: string[]) {
  const lineas = (await db.query(LINEAS, [movimientos, partidas])) as Linea[];
  return {
    movimientos: new Map(lineas.map((linea) => [linea.id_movimiento, decir(linea)])),
    partidas: new Map(lineas.map((linea) => [linea.id_partida, decir(linea)])),
  };
}
