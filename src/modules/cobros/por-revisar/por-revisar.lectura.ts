import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { parametro } from '../../agenda/agenda.errores';
import { DESDE_CIERRE, nombre } from '../../caja/cierre-caja.consulta';
import { leerPagina, soloFiltros } from '../caja/cobro.lectura';
import type { SesionCobros } from '../caja/sesion-cobros';
import { instante, nombreDe } from '../cobros.comun';
import { enBanco } from './en-banco';
import { TIPOS_POR_REVISAR, TipoPorRevisar } from './por-revisar.dto';
import { Cuando, filtroDe, quienLoResolvio } from './revisados';

interface Documento {
  tipo: TipoPorRevisar;
  id: string;
  numero: string;
  fecha: string;
  quien: string | null;
  alumno: string | null;
  concepto: string;
  importe: string;
  efectivo: string;
  qr: string;
  referencias: string[];
  estado: string;
  version_fila: number;
  /** Quienes no pueden revisarlo: lo hicieron ellos o es su propia cuenta. */
  excluidos: string[];
  /** Quien lo registró todavía puede corregirlo si se observa. */
  espera: string | null;
  /** Quién dio el check y cuándo. */
  revisado: { por: string; en: string } | null;
  anulado: { por: string | null; en: string; motivo: string | null } | null;
  /** De un cierre de caja: lo que sobró o faltó, y cómo lo explicó quien cerró. */
  diferencia: string | null;
  motivo: string | null;
}

const COBROS = (
  en: Cuando,
) => `SELECT 'COBRO' AS tipo, c.id_cobro AS id, c.numero, c.fecha, ${nombreDe('u')} AS quien, ${nombreDe('a')} AS alumno,
    (SELECT string_agg(r.concepto, ', ' ORDER BY r.orden) FROM contabilidad.cobro_caja_renglon r WHERE r.id_cobro = c.id_cobro AND r.version = c.version) AS concepto,
    c.total AS importe, c.efectivo, c.qr, array_remove(ARRAY[c.referencia_qr::text], NULL) AS referencias, c.estado, c.version_registro AS version_fila,
    ARRAY(SELECT e.id_usuario::text FROM contabilidad.cobro_caja_evento e WHERE e.id_cobro = c.id_cobro AND e.tipo IN ('REGISTRADO', 'CORREGIDO')
          UNION SELECT c.id_estudiante::text WHERE c.id_estudiante IS NOT NULL) AS excluidos, NULL AS espera, ARRAY[c.id_usuario_creador, c.id_estudiante] AS personas, ${quienLoResolvio('COBROS', en)}
  FROM contabilidad.cobro_caja c LEFT JOIN persona.persona u ON u.id_persona = c.id_usuario_creador LEFT JOIN persona.persona a ON a.id_persona = c.id_estudiante
 WHERE ${filtroDe('COBROS', en)}`;

const DECLARACIONES = (
  en: Cuando,
) => `SELECT CASE d.origen WHEN 'MATRICULA' THEN 'MATRICULA' ELSE 'CLASE' END, d.id_declaracion, d.numero, d.fecha, ${nombreDe('u')}, x.alumnos,
    COALESCE(cv.nombre_version, m.nombre, 'Clase'), x.importe, x.efectivo, x.qr, x.referencias, d.estado, d.version_registro,
    ARRAY(SELECT e.id_usuario::text FROM contabilidad.declaracion_evento e WHERE e.id_declaracion = d.id_declaracion AND e.tipo IN ('DECLARADA', 'CORREGIDA')
          UNION SELECT t.id_persona::text WHERE t.id_persona IS NOT NULL UNION SELECT unnest(x.ids)::text),
    CASE WHEN x.por_autorizar > 0 THEN 'REBAJA_POR_AUTORIZAR'
         WHEN EXISTS (SELECT 1 FROM contabilidad.paquete_movimiento k JOIN contabilidad.paquete_alumno q USING (id_paquete_alumno)
                       WHERE k.id_declaracion = d.id_declaracion AND k.tipo = 'RESERVA' AND q.reservados > 0 AND q.estado IN ('POR_CONFIRMAR', 'OBSERVADO'))
         THEN 'PAQUETE_POR_CONFIRMAR' END,
    x.ids || ARRAY[t.id_persona, d.id_usuario_creador], ${quienLoResolvio('DECLARACIONES', en)}
  FROM contabilidad.declaracion_cobro d
  CROSS JOIN LATERAL (SELECT string_agg(${nombreDe('p')}, ', ' ORDER BY p.id_persona) AS alumnos, SUM(l.efectivo + l.qr) AS importe, SUM(l.efectivo) AS efectivo,
      SUM(l.qr) AS qr, COALESCE(array_agg(DISTINCT l.referencia_qr::text) FILTER (WHERE l.qr > 0), '{}') AS referencias, SUM(l.por_autorizar) AS por_autorizar,
      array_agg(l.id_estudiante) AS ids
    FROM contabilidad.declaracion_alumno l JOIN persona.persona p ON p.id_persona = l.id_estudiante WHERE l.id_declaracion = d.id_declaracion AND l.version = d.version) x
  LEFT JOIN servicios_educativos.cita c USING (id_cita) LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
  LEFT JOIN servicios_educativos.inscripcion_curso i ON i.id_inscripcion = d.id_inscripcion LEFT JOIN servicios_educativos.curso_version cv USING (id_curso_version)
  LEFT JOIN persona.persona_tutor t ON t.id_tutor = d.id_tutor LEFT JOIN persona.persona u ON u.id_persona = COALESCE(t.id_persona, d.id_usuario_creador)
 WHERE ${filtroDe('DECLARACIONES', en)}`;

const PAQUETES = (
  en: Cuando,
) => `SELECT 'PAQUETE', q.id_paquete_alumno, q.numero, q.fecha_venta, ${nombreDe('u')}, ${nombreDe('a')}, q.nombre, q.precio, q.efectivo, q.qr,
    CASE WHEN q.qr > 0 THEN ARRAY[q.referencia_qr::text] ELSE '{}' END, q.estado, q.version_registro,
    ARRAY(SELECT q.id_usuario_creador::text UNION SELECT q.id_estudiante::text UNION SELECT k.id_usuario::text FROM contabilidad.paquete_movimiento k
           WHERE k.id_paquete_alumno = q.id_paquete_alumno AND k.tipo = 'CORRECCION'), NULL, ARRAY[q.id_usuario_creador, q.id_estudiante], ${quienLoResolvio('PAQUETES', en)}
  FROM contabilidad.paquete_alumno q LEFT JOIN persona.persona u ON u.id_persona = q.id_usuario_creador LEFT JOIN persona.persona a ON a.id_persona = q.id_estudiante
 WHERE ${filtroDe('PAQUETES', en)}`;

const REBAJAS = (
  en: Cuando,
) => `SELECT 'REBAJA', b.id_rebaja, b.numero, b.fecha, ${nombreDe('u')}, ${nombreDe('a')}, b.motivo, b.importe, 0, 0, '{}'::text[], b.estado, b.version_registro,
    ARRAY[b.id_usuario_creador::text, b.id_estudiante::text], NULL, ARRAY[b.id_usuario_creador, b.id_estudiante], ${quienLoResolvio('REBAJAS', en)}
  FROM contabilidad.rebaja_deuda b LEFT JOIN contabilidad.cobro_caja c USING (id_cobro)
  LEFT JOIN persona.persona u ON u.id_persona = b.id_usuario_creador LEFT JOIN persona.persona a ON a.id_persona = b.id_estudiante
 WHERE ${filtroDe('REBAJAS', en)}`;

const CASTIGOS = (
  en: Cuando,
) => `SELECT 'CASTIGO', g.id_castigo, g.numero, g.fecha, ${nombreDe('u')}, ${nombreDe('a')}, g.motivo, g.importe, 0, 0, '{}'::text[], g.estado, g.version_registro,
    ARRAY[g.id_usuario_creador::text, g.id_estudiante::text], NULL, ARRAY[g.id_usuario_creador, g.id_estudiante], ${quienLoResolvio('CASTIGOS', en)}
  FROM contabilidad.castigo_deuda g LEFT JOIN persona.persona u ON u.id_persona = g.id_usuario_creador LEFT JOIN persona.persona a ON a.id_persona = g.id_estudiante
 WHERE ${filtroDe('CASTIGOS', en)}`;

/** Horas de un paquete que pasan a saldo a favor. */
const HORAS = (
  en: Cuando,
) => `SELECT 'HORAS_A_FAVOR', h.id_horas_a_favor, h.numero, h.fecha, ${nombreDe('u')}, ${nombreDe('a')}, h.motivo, h.valor, 0, 0, '{}'::text[], h.estado, h.version_registro,
    ARRAY[h.id_usuario_creador::text, h.id_estudiante::text], NULL, ARRAY[h.id_usuario_creador, h.id_estudiante], ${quienLoResolvio('HORAS', en)}
  FROM contabilidad.horas_a_favor h LEFT JOIN persona.persona u ON u.id_persona = h.id_usuario_creador LEFT JOIN persona.persona a ON a.id_persona = h.id_estudiante
 WHERE ${filtroDe('HORAS', en)}`;

/** La versión de un cierre es cuántos movimientos le llegaron después: si aparece otro, hay que volver a mirarlo. */
const CIERRES = (
  en: Cuando,
) => `SELECT 'CIERRE_CAJA', c.id_cierre, c.numero, c.fecha, ${nombre('ca')}, NULL, 'Cierre de caja · ' || ti.nombre, c.efectivo_cobrado + c.qr_esperado,
    c.efectivo_cobrado, c.qr_esperado, '{}'::text[], c.estado, pos.cantidad, array_remove(ARRAY[c.id_cajero, c.cerrado_por]::text[], NULL), NULL, ARRAY[c.id_cajero, c.cerrado_por], ${quienLoResolvio('CIERRES', en)}
  FROM ${DESDE_CIERRE} WHERE ${filtroDe('CIERRES', en)}`;

const ORDEN = {
  pendiente: 'fecha, tipo, id',
  revisado: 'revisado_en DESC, tipo, id DESC',
  anulado: 'anulado_en DESC NULLS LAST, tipo, id DESC',
};
const ESTADOS: Record<string, Cuando> = { POR_REVISAR: 'pendiente', REVISADO: 'revisado', ANULADO: 'anulado' };
const FILTROS = ['tipo', 'estado', 'desde', 'hasta', 'persona', 'pagina', 'limite'];

/**
 * Todo lo que espera a contabilidad, en una sola lista: lo más viejo primero. Con `estado=REVISADO`, lo que
 * ya tiene el check; con `estado=ANULADO`, lo que se anuló, se rechazó o se reabrió: lo último primero.
 */
@Injectable()
export class PorRevisarLectura {
  constructor(private readonly db: DataSource) {}

  async listar(sesion: SesionCobros, query: Record<string, unknown>) {
    soloFiltros(query, FILTROS);
    const { limite, salto, pagina } = leerPagina(query);
    const tipos = typeof query.tipo === 'string' && query.tipo ? query.tipo.split(',') : [...TIPOS_POR_REVISAR];
    if (!tipos.every((tipo) => (TIPOS_POR_REVISAR as readonly string[]).includes(tipo))) {
      throw parametro('tipo', 'Ese tipo de documento no existe.');
    }
    const estado = query.estado || 'POR_REVISAR';
    if (typeof estado !== 'string' || !Object.keys(ESTADOS).includes(estado)) {
      throw parametro('estado', 'El estado es POR_REVISAR, REVISADO o ANULADO.');
    }
    const cuando = ESTADOS[estado];
    const persona = typeof query.persona === 'string' ? query.persona.trim().slice(0, 80) : '';
    // Las cajas las ve quien las controla.
    const fuentes = [
      COBROS,
      DECLARACIONES,
      PAQUETES,
      REBAJAS,
      CASTIGOS,
      HORAS,
      ...(sesion.revisaCajas ? [CIERRES] : []),
    ].map((fuente) => fuente(cuando));
    const base = `WITH todo AS (${fuentes.join('\nUNION ALL ')}), elegidos AS (
      SELECT * FROM todo WHERE ($1::date IS NULL OR fecha >= $1) AND ($2::date IS NULL OR fecha <= $2)
         AND CASE WHEN $3 = '' THEN true WHEN $3 ~ '^[0-9]{1,18}$' THEN $3::bigint = ANY (personas)
                  ELSE strpos(${sinTildes("CONCAT_WS(' ', quien, alumno)")}, ${sinTildes('$3')}) > 0 END)`;
    const valores = [
      query.desde ? exigirFecha(query.desde, 'desde') : null,
      query.hasta ? exigirFecha(query.hasta, 'hasta') : null,
      persona,
    ];
    const [cuentas, filas] = (await Promise.all([
      this.db.query(
        `${base} SELECT tipo, COUNT(*)::int AS cantidad, SUM(importe)::numeric(14,2)::text AS importe FROM elegidos GROUP BY 1`,
        valores,
      ),
      this.db.query(
        `${base} SELECT tipo, id::text, numero, fecha::text, NULLIF(quien, '') AS quien, NULLIF(alumno, '') AS alumno, concepto, importe::numeric(12,2)::text,
                efectivo::numeric(12,2)::text, qr::numeric(12,2)::text, referencias, estado, version_fila, excluidos, espera, cierre.*,
                CASE WHEN revisado_en IS NOT NULL THEN json_build_object('por', revisado_por, 'en', ${instante('revisado_en')}) END AS revisado,
                CASE WHEN anulado_en IS NOT NULL THEN json_build_object('por', NULLIF(anulado_por, ''), 'en', ${instante('anulado_en')}, 'motivo', anulado_motivo) END AS anulado
           FROM elegidos LEFT JOIN LATERAL (SELECT z.diferencia::text, z.motivo_diferencia AS motivo FROM contabilidad.cierre_caja z
                                              WHERE tipo = 'CIERRE_CAJA' AND z.id_cierre = elegidos.id) cierre ON true
          WHERE tipo = ANY ($4::text[]) ORDER BY ${ORDEN[cuando]} LIMIT ${limite} OFFSET ${salto}`,
        [...valores, tipos],
      ),
    ])) as [Array<{ tipo: TipoPorRevisar; cantidad: number; importe: string }>, Documento[]];
    const resumen = Object.fromEntries(
      TIPOS_POR_REVISAR.map((tipo) => {
        const cuenta = cuentas.find((una) => una.tipo === tipo);
        return [tipo, { cantidad: cuenta?.cantidad ?? 0, importe: cuenta?.importe ?? '0.00' }];
      }),
    );
    const total = cuentas.filter(({ tipo }) => tipos.includes(tipo)).reduce((suma, { cantidad }) => suma + cantidad, 0);
    const banco = await enBanco(this.db, filas);
    return {
      ...{ total, pagina, limite, resumen },
      documentos: filas.map(({ referencias, excluidos, espera, ...fila }, i) => ({
        ...fila,
        referencia_qr: referencias.join(', ') || null,
        en_banco: banco[i],
        /** Qué hay que resolver antes: una rebaja por autorizar o un paquete por confirmar. */
        espera,
        // De lo ya revisado, aquí solo se anula un cobro.
        acciones:
          cuando === 'anulado' || (cuando === 'revisado' && fila.tipo !== 'COBRO')
            ? []
            : accionesDe(sesion, { ...fila, espera, excluidos, en_banco: banco[i] }),
      })),
    };
  }
}

/** Los servicios lo vuelven a exigir. */
export function accionesDe(
  sesion: SesionCobros,
  documento: Pick<Documento, 'tipo' | 'estado' | 'espera' | 'excluidos'> & { en_banco: boolean | null },
): string[] {
  const { tipo, estado, espera, excluidos, en_banco } = documento;
  const suyo = excluidos.includes(sesion.idPersona);
  if (estado === 'REVISADO' && tipo === 'COBRO') return sesion.revisa && sesion.revierte && !suyo ? ['ANULAR'] : [];
  if (suyo) return [];
  if (tipo === 'CIERRE_CAJA') return sesion.revisaCajas ? ['REVISAR'] : [];
  if (tipo === 'CASTIGO') return sesion.apruebaCastigos ? ['REVISAR', 'RECHAZAR'] : [];
  if (tipo === 'REBAJA') {
    const puede = estado === 'POR_AUTORIZAR' ? sesion.autorizaRebajas : sesion.revisa;
    return puede ? ['REVISAR', 'RECHAZAR'] : [];
  }
  if (!sesion.revisa) return [];
  if (tipo === 'HORAS_A_FAVOR') return ['REVISAR', 'RECHAZAR'];
  const revisar = espera || en_banco === false ? [] : ['REVISAR'];
  if (tipo === 'COBRO') return estado === 'POR_REVISAR' ? [...revisar, 'OBSERVAR', 'ANULAR'] : ['ANULAR'];
  return [...revisar, 'OBSERVAR'];
}
