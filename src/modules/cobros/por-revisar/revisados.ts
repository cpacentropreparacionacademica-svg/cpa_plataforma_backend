import { nombre, REQUIERE_REVISION } from '../../caja/cierre-caja.consulta';
import { nombreDe } from '../cobros.comun';

/** Quién dio el check y cuándo, en las mismas columnas para todos. */
const check = (por: string, en: string) =>
  `(SELECT ${nombreDe('z')} FROM persona.persona z WHERE z.id_persona = ${por}) AS revisado_por, ${en} AS revisado_en`;

/** De cada fuente: qué se considera por revisar, qué ya revisado, y quién lo revisó. */
export const CUANDO = {
  COBROS: {
    pendiente: `c.estado IN ('POR_REVISAR', 'OBSERVADO')`,
    revisado: `c.estado = 'REVISADO'`,
    check: check('c.revisado_por', 'c.revisado_en'),
  },
  DECLARACIONES: {
    pendiente: `d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')`,
    revisado: `d.estado = 'CONFIRMADA'`,
    check: check('d.confirmada_por', 'd.confirmada_en'),
  },
  /** Los de un cobro no salen aparte: se revisan con él. */
  PAQUETES: {
    pendiente: `q.estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND q.id_cobro IS NULL`,
    revisado: `q.estado = 'VIGENTE' AND q.id_cobro IS NULL`,
    check: check('q.confirmado_por', 'q.confirmado_en'),
  },
  /** Dentro de un cobro sin check solo sale la que falta autorizar. */
  REBAJAS: {
    pendiente: `(b.estado = 'POR_AUTORIZAR' OR (b.estado = 'POR_REVISAR' AND COALESCE(c.estado, 'REVISADO') NOT IN ('POR_REVISAR', 'OBSERVADO')))`,
    // La que entró con su cobro no tiene check propio.
    revisado: `b.estado = 'REVISADA' AND b.id_transaccion IS DISTINCT FROM c.id_transaccion`,
    check: check('b.revisada_por', 'b.revisada_en'),
  },
  CASTIGOS: {
    pendiente: `g.estado = 'PROPUESTO'`,
    revisado: `g.estado = 'APROBADO'`,
    check: check('g.resuelto_por', 'g.resuelto_en'),
  },
  HORAS: {
    pendiente: `h.estado = 'PROPUESTO'`,
    revisado: `h.estado = 'APROBADO'`,
    check: check('h.resuelto_por', 'h.resuelto_en'),
  },
  CIERRES: {
    pendiente: REQUIERE_REVISION,
    revisado: `c.estado = 'REVISADO' AND NOT ${REQUIERE_REVISION}`,
    check: `${nombre('re')} AS revisado_por, c.revisado_en AS revisado_en`,
  },
};
