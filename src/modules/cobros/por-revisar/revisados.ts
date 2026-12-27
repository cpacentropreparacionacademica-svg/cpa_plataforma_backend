import { nombre, REQUIERE_REVISION } from '../../caja/cierre-caja.consulta';
import { nombreDe } from '../cobros.comun';

/** Quién dio el check y cuándo, en las mismas columnas para todos. */
const check = (por: string, en: string) =>
  `(SELECT ${nombreDe('z')} FROM persona.persona z WHERE z.id_persona = ${por}) AS revisado_por, ${en} AS revisado_en`;

/** Quién lo anuló, cuándo y por qué. */
const anulo = (por: string, en: string, motivo: string) =>
  `(SELECT ${nombreDe('z')} FROM persona.persona z WHERE z.id_persona = ${por}) AS anulado_por, ${en} AS anulado_en, ${motivo} AS anulado_motivo`;
const deSuHistorial = (tabla: string, clave: string, tipo: string) => {
  const ultimo = (campo: string) =>
    `(SELECT h.${campo} FROM contabilidad.${tabla} h WHERE h.${clave} AND h.tipo = '${tipo}' ORDER BY h.momento DESC LIMIT 1)`;
  return anulo(ultimo('id_usuario'), ultimo('momento'), ultimo('motivo'));
};

/** De cada fuente: qué se considera por revisar, qué ya revisado o anulado, y quién lo hizo. */
const CUANDO = {
  COBROS: {
    pendiente: `c.estado IN ('POR_REVISAR', 'OBSERVADO')`,
    revisado: `c.estado = 'REVISADO'`,
    check: check('c.revisado_por', 'c.revisado_en'),
    anulado: `c.estado = 'ANULADO'`,
    anulo: deSuHistorial('cobro_caja_evento', 'id_cobro = c.id_cobro', 'ANULADO'),
  },
  DECLARACIONES: {
    pendiente: `d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')`,
    revisado: `d.estado = 'CONFIRMADA'`,
    check: check('d.confirmada_por', 'd.confirmada_en'),
    anulado: `d.estado = 'RETIRADA'`,
    anulo: deSuHistorial('declaracion_evento', 'id_declaracion = d.id_declaracion', 'RETIRADA'),
  },
  /** Los de un cobro no salen aparte: se revisan con él. */
  PAQUETES: {
    pendiente: `q.estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND q.id_cobro IS NULL`,
    revisado: `q.estado = 'VIGENTE' AND q.id_cobro IS NULL`,
    check: check('q.confirmado_por', 'q.confirmado_en'),
    anulado: `q.estado = 'ANULADO' AND q.id_cobro IS NULL`,
    anulo: deSuHistorial('paquete_movimiento', 'id_paquete_alumno = q.id_paquete_alumno', 'ANULACION'),
  },
  /** Dentro de un cobro sin check solo sale la que falta autorizar. */
  REBAJAS: {
    pendiente: `(b.estado = 'POR_AUTORIZAR' OR (b.estado = 'POR_REVISAR' AND COALESCE(c.estado, 'REVISADO') NOT IN ('POR_REVISAR', 'OBSERVADO')))`,
    // La que entró con su cobro no tiene check propio.
    revisado: `b.estado = 'REVISADA' AND b.id_transaccion IS DISTINCT FROM c.id_transaccion`,
    check: check('b.revisada_por', 'b.revisada_en'),
    // La que cayó con su cobro ya se ve en él.
    anulado: `b.estado IN ('RECHAZADA', 'ANULADA') AND c.estado IS DISTINCT FROM 'ANULADO'`,
    anulo: anulo('b.id_usuario_modificacion', 'b.fecha_modificacion', 'b.resuelta_motivo'),
  },
  CASTIGOS: {
    pendiente: `g.estado = 'PROPUESTO'`,
    revisado: `g.estado = 'APROBADO'`,
    check: check('g.resuelto_por', 'g.resuelto_en'),
    anulado: `g.estado IN ('RECHAZADO', 'ANULADO')`,
    anulo: anulo(
      'g.id_usuario_modificacion',
      'g.fecha_modificacion',
      'COALESCE(g.motivo_anulacion, g.resuelto_motivo)',
    ),
  },
  HORAS: {
    pendiente: `h.estado = 'PROPUESTO'`,
    revisado: `h.estado = 'APROBADO'`,
    check: check('h.resuelto_por', 'h.resuelto_en'),
    anulado: `h.estado IN ('RECHAZADO', 'ANULADO')`,
    anulo: anulo(
      'h.id_usuario_modificacion',
      'h.fecha_modificacion',
      'COALESCE(h.motivo_anulacion, h.resuelto_motivo)',
    ),
  },
  CIERRES: {
    pendiente: REQUIERE_REVISION,
    revisado: `c.estado = 'REVISADO' AND NOT ${REQUIERE_REVISION}`,
    check: `${nombre('re')} AS revisado_por, c.revisado_en AS revisado_en`,
    anulado: `c.estado = 'REABIERTO'`,
    anulo: anulo('c.reabierto_por', 'c.reabierto_en', 'c.motivo_reapertura'),
  },
};

export type Cuando = 'pendiente' | 'revisado' | 'anulado';
type Fuente = keyof typeof CUANDO;
const SIN_ANULAR = 'NULL::text AS anulado_por, NULL::timestamptz AS anulado_en, NULL::text AS anulado_motivo';

export const filtroDe = (fuente: Fuente, en: Cuando): string => CUANDO[fuente][en];
/** Las mismas cinco columnas para todos. Quién anuló se busca solo en la lista de anulados. */
export const quienLoResolvio = (fuente: Fuente, en: Cuando): string =>
  `${CUANDO[fuente].check}, ${en === 'anulado' ? CUANDO[fuente].anulo : SIN_ANULAR}`;
