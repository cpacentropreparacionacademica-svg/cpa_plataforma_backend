import { EntityManager } from 'typeorm';
import { normalizarReferencia } from './texto';
import { CENTIMOS, CuentaBancaria } from './conciliacion.comun';
import { Alias, Entrada, ItemLibro, LineaBanco, ReglaConcepto, ReglaPagador, Respaldo } from './motor/tipos';

/**
 * De dónde sale cada pista. Las tablas de cobros y de feriados pueden no estar todavía en la base:
 * su consulta se salta y empieza a usarse sola cuando llegan.
 */
interface Pista {
  requiere?: string;
  sql: string;
}
const ACTIVO = (alias: string) => `lower(COALESCE(${alias}.estado_registro::text, 'activo')) IN ('activo', 'true')`;

/** Personas de cada asiento: `P` y número si es un proveedor. $1 = asientos. */
const PERSONAS: Pista[] = [
  {
    sql: `SELECT t.id_transaccion::text AS id, x.persona FROM contabilidad.transaccion t
            CROSS JOIN LATERAL (VALUES (t.id_cliente::text), (t.id_empleado::text), ('P' || t.id_proveedor)) x(persona)
           WHERE t.id_transaccion = ANY ($1::bigint[]) AND x.persona IS NOT NULL
          UNION SELECT id_transaccion::text, id_cliente::text FROM contabilidad.transaccion_detalle_venta
           WHERE id_transaccion = ANY ($1::bigint[]) AND id_cliente IS NOT NULL
          UNION SELECT t.id_transaccion::text, u.id_persona::text FROM contabilidad.transaccion t
            JOIN contabilidad.pago_tutor p USING (id_pago_tutor) JOIN persona.persona_tutor u ON u.id_tutor = p.id_tutor
           WHERE t.id_transaccion = ANY ($1::bigint[])`,
  },
  {
    requiere: 'contabilidad.declaracion_alumno',
    sql: `SELECT d.id_transaccion::text AS id, a.id_estudiante::text AS persona
            FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
           WHERE d.id_transaccion = ANY ($1::bigint[]) AND a.qr > 0`,
  },
  {
    requiere: 'contabilidad.recibo_cobro',
    sql: `SELECT r.id_transaccion::text AS id, COALESCE(r.id_estudiante, u.id_persona)::text AS persona
            FROM contabilidad.recibo_cobro r LEFT JOIN persona.persona_tutor u ON u.id_tutor = r.id_tutor
           WHERE r.id_transaccion = ANY ($1::bigint[])
          UNION SELECT p.id_transaccion_pago::text, u.id_persona::text FROM contabilidad.pago_tutor p
            JOIN persona.persona_tutor u ON u.id_tutor = p.id_tutor WHERE p.id_transaccion_pago = ANY ($1::bigint[])`,
  },
  {
    requiere: 'contabilidad.paquete_alumno',
    sql: `SELECT id_transaccion::text AS id, id_estudiante::text AS persona FROM contabilidad.paquete_alumno
           WHERE id_transaccion = ANY ($1::bigint[])`,
  },
];

/** Referencias de cada asiento, con el documento y el importe que respaldan. $1 = asientos. */
const RESPALDOS: Pista[] = [
  {
    sql: `SELECT t.id_transaccion::text AS id, NULL AS numero, p.referencia_pago AS referencia, NULL::float8 AS importe
            FROM contabilidad.transaccion t JOIN contabilidad.pago_tutor p USING (id_pago_tutor)
           WHERE t.id_transaccion = ANY ($1::bigint[]) AND p.referencia_pago IS NOT NULL`,
  },
  {
    requiere: 'contabilidad.declaracion_alumno',
    sql: `SELECT d.id_transaccion::text AS id, d.numero, a.referencia_qr AS referencia, ${CENTIMOS('a.qr')} AS importe
            FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
           WHERE d.id_transaccion = ANY ($1::bigint[]) AND a.qr > 0`,
  },
  {
    requiere: 'contabilidad.recibo_cobro',
    sql: `SELECT id_transaccion::text AS id, numero, referencia_qr AS referencia, ${CENTIMOS('qr')} AS importe
            FROM contabilidad.recibo_cobro WHERE id_transaccion = ANY ($1::bigint[]) AND qr > 0
          UNION ALL SELECT id_transaccion_pago::text, numero, referencia_pago, NULL FROM contabilidad.pago_tutor
           WHERE id_transaccion_pago = ANY ($1::bigint[]) AND referencia_pago IS NOT NULL`,
  },
  {
    requiere: 'contabilidad.cobro_caja',
    sql: `SELECT id_transaccion::text AS id, numero, COALESCE(referencia_qr, '') AS referencia, ${CENTIMOS('qr')} AS importe
            FROM contabilidad.cobro_caja WHERE id_transaccion = ANY ($1::bigint[])`,
  },
  {
    requiere: 'contabilidad.paquete_alumno',
    sql: `SELECT id_transaccion::text AS id, numero, referencia_qr AS referencia, ${CENTIMOS('qr')} AS importe
            FROM contabilidad.paquete_alumno WHERE id_transaccion = ANY ($1::bigint[]) AND qr > 0`,
  },
  // Al final: compras, sueldos y cuotas no tienen documento propio aquí y se buscan por su asiento.
  {
    sql: `SELECT id_transaccion::text AS id, numero, '' AS referencia, NULL::float8 AS importe
            FROM contabilidad.asiento_numero WHERE id_transaccion = ANY ($1::bigint[])`,
  },
];

export const FERIADOS: Pista = {
  requiere: 'servicios_educativos.feriado',
  sql: `SELECT f.fecha::text AS fecha FROM servicios_educativos.feriado f WHERE ${ACTIVO('f')}`,
};
/** Cobros por QR que el tutor declaró y nadie confirmó: el dinero puede estar ya en el banco. */
const DECLARACIONES: Pista = {
  requiere: 'contabilidad.declaracion_alumno',
  sql: `SELECT 'D' || d.id_declaracion AS id, d.numero, d.fecha::text AS fecha, ${CENTIMOS('SUM(a.qr)')} AS importe,
               array_agg(a.id_estudiante::text) AS personas,
               json_agg(json_build_object('referencia', a.referencia_qr, 'importe', ${CENTIMOS('a.qr')})) AS respaldos,
               d.estado = 'OBSERVADA' OR 'DEVUELTA' = (SELECT v.tipo FROM contabilidad.declaracion_evento v
                 WHERE v.id_declaracion = d.id_declaracion ORDER BY v.id_evento DESC LIMIT 1) AS devuelta
          FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
         WHERE d.estado IN ('POR_CONFIRMAR', 'OBSERVADA') AND a.qr > 0 GROUP BY d.id_declaracion`,
};

/** Lo mismo, con los cobros de ventanilla que esperan el check. */
const COBROS_DE_CAJA: Pista = {
  requiere: 'contabilidad.cobro_caja',
  sql: `SELECT 'C' || c.id_cobro AS id, c.numero, c.fecha::text AS fecha, ${CENTIMOS('c.qr')} AS importe,
               array_remove(ARRAY[c.id_estudiante::text], NULL) AS personas,
               json_build_array(json_build_object('referencia', c.referencia_qr, 'importe', ${CENTIMOS('c.qr')})) AS respaldos,
               c.estado = 'OBSERVADO' AS devuelta
          FROM contabilidad.cobro_caja c WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO') AND c.qr > 0`,
};

async function consultar<T>(manager: EntityManager, pistas: Pista[], parametros: unknown[] = []): Promise<T[]> {
  const filas: T[] = [];
  for (const { requiere, sql } of pistas) {
    if (requiere) {
      const [{ existe }] = (await manager.query(`SELECT to_regclass($1) IS NOT NULL AS existe`, [requiere])) as Array<{
        existe: boolean;
      }>;
      if (!existe) continue;
    }
    filas.push(...((await manager.query(sql, parametros)) as T[]));
  }
  return filas;
}

const agrupar = <T extends { id: string }>(filas: T[]): Map<string, T[]> => {
  const grupos = new Map<string, T[]>();
  for (const fila of filas) grupos.set(fila.id, [...(grupos.get(fila.id) ?? []), fila]);
  return grupos;
};

/** Personas de cada asiento. */
export async function personasDe(manager: EntityManager, asientos: string[]): Promise<Map<string, string[]>> {
  const filas = agrupar(await consultar<{ id: string; persona: string }>(manager, PERSONAS, [asientos]));
  return new Map([...filas].map(([id, suyas]) => [id, [...new Set(suyas.map(({ persona }) => persona))]]));
}

export interface Rotulo {
  numero: string | null;
  referencias: string[];
  personas: string[];
}
/** Lo que identifica a cada asiento en pantalla: su documento, sus referencias y de quién es. */
export async function rotulosDe(manager: EntityManager, asientos: string[]): Promise<Map<string, Rotulo>> {
  const personas = await personasDe(manager, asientos);
  const respaldos = agrupar(await consultar<Respaldado>(manager, RESPALDOS, [asientos]));
  const nombres = nombresDe(await cargarAlias(manager, [...new Set([...personas.values()].flat())]));
  return new Map(
    asientos.map((id) => {
      const suyos = respaldos.get(id) ?? [];
      return [
        id,
        {
          numero: suyos.find(({ numero }) => numero)?.numero ?? null,
          referencias: [...new Set(suyos.map(({ referencia }) => referencia).filter(Boolean))],
          personas: (personas.get(id) ?? []).flatMap((persona) => nombres.get(persona) ?? []),
        },
      ];
    }),
  );
}

/** El nombre propio de cada persona, sin los de su familia. */
export const nombresDe = (alias: Alias[]): Map<string, string> =>
  new Map(
    alias
      .filter(({ rol }) => rol !== 'padre o tutor del alumno')
      .map(({ id, nombres, apellidos }) => [id, `${nombres} ${apellidos}`.trim()]),
  );

type Respaldado = { id: string; numero: string | null; referencia: string; importe: number | null };

/** Todo lo pendiente de una cuenta bancaria, listo para emparejar. */
export async function cargarEntrada(manager: EntityManager, cuenta: CuentaBancaria): Promise<Entrada> {
  const banco = (await manager.query(
    `SELECT m.id_movimiento_banco::text AS id, m.fecha::text AS fecha, ${CENTIMOS('m.importe')} AS importe, m.referencia, m.detalle
       FROM contabilidad.movimiento_banco m
      WHERE m.id_cuenta_bancaria = $1 AND m.vigente AND NOT EXISTS (
            SELECT 1 FROM contabilidad.conciliacion_item i WHERE i.id_movimiento_banco = m.id_movimiento_banco AND i.vigente)
      ORDER BY m.fecha, m.id_movimiento_banco`,
    [cuenta.id],
  )) as LineaBanco[];
  const asientos = (await manager.query(
    `SELECT v.id_movimiento::text AS id, v.id_transaccion::text AS id_documento, v.fecha::text AS fecha, ${CENTIMOS('v.importe')} AS importe,
            v.glosa, v.id_transaccion_revertida::text AS revierte,
            v.id_cuenta IN (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'CANAL_COBRO_QR') AS qr
       FROM contabilidad.v_libro_banco v
      WHERE v.id_cuenta_bancaria = $1 AND v.id_grupo IS NULL AND v.importe <> 0 AND (NOT v.anterior OR v.inicial_pendiente)
      ORDER BY v.fecha, v.id_movimiento`,
    [cuenta.id],
  )) as Array<Omit<ItemLibro, 'clase' | 'numero' | 'respaldos' | 'personas'>>;

  const documentos = [[...new Set(asientos.map(({ id_documento }) => id_documento))]];
  const personas = await personasDe(manager, documentos[0]);
  const respaldos = agrupar(await consultar<Respaldado>(manager, RESPALDOS, documentos));
  const libro: ItemLibro[] = asientos.map((asiento) => {
    const suyos = respaldos.get(asiento.id_documento) ?? [];
    return {
      ...asiento,
      clase: 'ASIENTO',
      numero: suyos.find(({ numero }) => numero)?.numero ?? null,
      respaldos: suyos.filter(({ referencia }) => referencia),
      personas: personas.get(asiento.id_documento) ?? [],
    };
  });
  const declaradas = await consultar<{
    id: string;
    numero: string;
    fecha: string;
    importe: number;
    personas: string[];
    respaldos: Respaldo[];
    devuelta: boolean | null;
  }>(manager, libro.some(({ qr }) => qr) || (await cobraPorQr(manager, cuenta)) ? [DECLARACIONES, COBROS_DE_CAJA] : []);
  for (const d of declaradas) {
    if (cuenta.desde && d.fecha < cuenta.desde) continue;
    libro.push({
      ...d,
      devuelta: Boolean(d.devuelta),
      clase: 'DECLARACION',
      id_documento: d.id,
      glosa: null,
      qr: true,
      revierte: null,
    });
  }

  const quienes = [...new Set(libro.flatMap((item) => item.personas))];
  const reglas = (await manager.query(
    `SELECT id_regla::text AS id, tipo, patron, id_persona::text, clase, id_cuenta::text, veces
       FROM contabilidad.conciliacion_regla WHERE activa ORDER BY id_regla`,
  )) as Array<ReglaPagador & ReglaConcepto & { tipo: string }>;
  const [{ hasta }] = (await manager.query(
    `SELECT MAX(hasta)::text AS hasta FROM contabilidad.extracto_bancario WHERE id_cuenta_bancaria = $1 AND estado = 'VIGENTE'`,
    [cuenta.id],
  )) as Array<{ hasta: string | null }>;
  return {
    banco,
    libro,
    alias: await cargarAlias(manager, quienes),
    pagadores: reglas.filter(({ tipo }) => tipo === 'PAGADOR'),
    conceptos: reglas.filter(({ tipo }) => tipo === 'CONCEPTO'),
    usadas: await referenciasUsadas(manager, cuenta.id),
    feriados: new Set((await consultar<{ fecha: string }>(manager, [FERIADOS])).map(({ fecha }) => fecha)),
    ventana: cuenta.dias_ventana,
    hasta,
    dias_aviso: cuenta.dias_aviso,
  };
}

async function cobraPorQr(manager: EntityManager, cuenta: CuentaBancaria): Promise<boolean> {
  const filas = (await manager.query(
    `SELECT 1 FROM contabilidad.cuenta_bancaria_libro l JOIN contabilidad.configuracion_cuenta_operativa o USING (id_cuenta)
      WHERE l.id_cuenta_bancaria = $1 AND o.codigo = 'CANAL_COBRO_QR'`,
    [cuenta.id],
  )) as unknown[];
  return filas.length > 0;
}

/** Nombres con que puede aparecer cada persona: el suyo y, si es alumno, los de su familia. */
export async function cargarAlias(manager: EntityManager, ids: string[]): Promise<Alias[]> {
  const personas = ids.filter((id) => /^\d+$/.test(id));
  const proveedores = ids.filter((id) => /^P\d+$/.test(id)).map((id) => id.slice(1));
  return (await manager.query(
    `SELECT p.id_persona::text AS id, COALESCE(p.nombres, '') AS nombres, COALESCE(p.apellidos, '') AS apellidos,
            CASE WHEN EXISTS (SELECT 1 FROM persona.persona_estudiante e WHERE e.id_persona = p.id_persona) THEN 'alumno'
                 WHEN EXISTS (SELECT 1 FROM persona.persona_tutor u WHERE u.id_persona = p.id_persona) THEN 'tutor'
                 ELSE 'empleado' END AS rol, false AS compartido
       FROM persona.persona p WHERE p.id_persona = ANY ($1::bigint[])
     UNION ALL
     SELECT ep.id_estudiante::text, COALESCE(p.nombres, ''), COALESCE(p.apellidos, ''), 'padre o tutor del alumno',
            (SELECT COUNT(*) > 1 FROM persona.estudiante_padre h WHERE h.id_padre = ep.id_padre AND ${ACTIVO('h')})
       FROM persona.estudiante_padre ep JOIN persona.persona_padre d ON d.id_padre = ep.id_padre
       JOIN persona.persona p ON p.id_persona = d.id_persona
      WHERE ep.id_estudiante = ANY ($1::bigint[]) AND ${ACTIVO('ep')}
     UNION ALL
     SELECT 'P' || v.id_proveedor, v.nombre_proveedor, '', 'proveedor', false
       FROM persona.proveedor v WHERE v.id_proveedor = ANY ($2::bigint[])`,
    [personas, proveedores],
  )) as Alias[];
}

/** Referencias de los cobros ya conciliados: si una vuelve a aparecer, algo está repetido. */
async function referenciasUsadas(manager: EntityManager, idCuenta: string): Promise<Set<string>> {
  const conciliados = (await manager.query(
    `SELECT DISTINCT l.id_transaccion::text AS id FROM contabilidad.conciliacion_grupo g
       JOIN contabilidad.conciliacion_item i ON i.id_grupo = g.id_grupo AND i.vigente
       JOIN contabilidad.transaccion_movimiento_cuenta l ON l.id_movimiento = i.id_movimiento
      WHERE g.id_cuenta_bancaria = $1 AND g.vigente AND EXISTS (
            SELECT 1 FROM contabilidad.conciliacion_item b WHERE b.id_grupo = g.id_grupo AND b.id_movimiento_banco IS NOT NULL)`,
    [idCuenta],
  )) as Array<{ id: string }>;
  const filas = await consultar<Respaldado>(manager, RESPALDOS, [conciliados.map(({ id }) => id)]);
  return new Set(filas.map(({ referencia }) => normalizarReferencia(referencia)).filter(Boolean));
}
