import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { parametro } from '../../agenda/agenda.errores';
import { leerPagina, soloFiltros } from '../caja/cobro.lectura';
import type { SesionCobros } from '../caja/sesion-cobros';
import { Db, exigirId, instante, noEncontrado, nombreDe } from '../cobros.comun';
import { DOCUMENTO } from '../deudas/deudas.lectura';

const ESTADOS = ['PROPUESTO', 'APROBADO', 'RECHAZADO', 'ANULADO'];
const QUE = 'No se encontró el castigo.';

export interface CastigoFila {
  id: string;
  numero: string;
  fecha: string;
  alumno: { id: string; nombre: string };
  importe: string;
  recuperado: string;
  saldo: string;
  motivo: string;
  estado: 'PROPUESTO' | 'APROBADO' | 'RECHAZADO' | 'ANULADO';
  propuesto_por: { id: string; nombre: string };
  propuesto_en: string;
  resuelto_por: string | null;
  resuelto_en: string | null;
  resuelto_motivo: string | null;
  motivo_anulacion: string | null;
  id_asiento: string | null;
  numero_asiento: string | null;
  version_fila: number;
  partidas: Array<{ id_partida: string; documento: string; fecha: string; importe: string }>;
}

/** Lo ya cobrado de una deuda castigada, con check o sin él. */
export const RECUPERADO = `COALESCE((SELECT SUM(r.importe) FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
    WHERE r.id_castigo = g.id_castigo AND c.estado <> 'ANULADO'), 0)`;

const COLUMNAS = `g.id_castigo::text AS id, g.numero, g.fecha::text, json_build_object('id', g.id_estudiante::text, 'nombre', ${nombreDe('a')}) AS alumno,
  g.importe::text, ${RECUPERADO}::numeric(12,2)::text AS recuperado,
  (CASE g.estado WHEN 'APROBADO' THEN GREATEST(g.importe - ${RECUPERADO} - contabilidad.fn_castigo_entregado(g.id_castigo), 0) ELSE 0 END)::numeric(12,2)::text AS saldo, g.motivo, g.estado,
  json_build_object('id', g.id_usuario_creador::text, 'nombre', ${nombreDe('u')}) AS propuesto_por, ${instante('g.fecha_registro')} AS propuesto_en,
  CASE WHEN g.resuelto_por IS NOT NULL THEN ${nombreDe('v')} END AS resuelto_por, ${instante('g.resuelto_en')} AS resuelto_en, g.resuelto_motivo,
  g.motivo_anulacion, g.id_transaccion::text AS id_asiento, n.numero AS numero_asiento, g.version_registro AS version_fila,
  (SELECT json_agg(json_build_object('id_partida', d.id_partida::text, 'documento', ${DOCUMENTO('p.id_transaccion')}, 'fecha', p.fecha::text,
            'importe', d.importe::text) ORDER BY p.fecha, d.id_partida)
     FROM contabilidad.castigo_deuda_detalle d JOIN contabilidad.partida_abierta p USING (id_partida) WHERE d.id_castigo = g.id_castigo) AS partidas`;
const TABLAS = `contabilidad.castigo_deuda g LEFT JOIN persona.persona a ON a.id_persona = g.id_estudiante
  LEFT JOIN persona.persona u ON u.id_persona = g.id_usuario_creador LEFT JOIN persona.persona v ON v.id_persona = g.resuelto_por
  LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = g.id_transaccion`;

/** Los servicios lo vuelven a exigir. */
export function accionesDeCastigo(
  sesion: SesionCobros,
  { estado, alumno, propuesto_por }: Pick<CastigoFila, 'estado' | 'alumno' | 'propuesto_por'>,
): string[] {
  if (estado !== 'PROPUESTO' || !sesion.apruebaCastigos) return [];
  return [alumno.id, propuesto_por.id].includes(sesion.idPersona) ? [] : ['APROBAR', 'RECHAZAR'];
}

@Injectable()
export class CastigosLectura {
  constructor(private readonly dataSource: DataSource) {}

  async listar(sesion: SesionCobros, query: Record<string, unknown>) {
    soloFiltros(query, ['estado', 'estudiante', 'desde', 'hasta', 'pagina', 'limite']);
    const { limite, salto, pagina } = leerPagina(query);
    const estados = typeof query.estado === 'string' && query.estado ? query.estado.split(',') : ESTADOS;
    if (!estados.every((estado) => ESTADOS.includes(estado))) throw parametro('estado', 'Ese estado no existe.');
    if (query.estudiante && !/^[1-9]\d{0,17}$/.test(String(query.estudiante))) {
      throw parametro('estudiante', 'Ese alumno no es válido.');
    }
    const valores = [
      ...[estados, query.estudiante || null, query.desde ? exigirFecha(query.desde, 'desde') : null],
      query.hasta ? exigirFecha(query.hasta, 'hasta') : null,
    ];
    const donde = `g.estado = ANY ($1::text[]) AND ($2::bigint IS NULL OR g.id_estudiante = $2) AND ($3::date IS NULL OR g.fecha >= $3)
      AND ($4::date IS NULL OR g.fecha <= $4)`;
    const [[resumen], castigos] = (await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total, COALESCE(SUM(g.importe) FILTER (WHERE g.estado = 'APROBADO'), 0)::numeric(14,2)::text AS castigado,
                COALESCE(SUM(${RECUPERADO}) FILTER (WHERE g.estado = 'APROBADO'), 0)::numeric(14,2)::text AS recuperado
           FROM contabilidad.castigo_deuda g WHERE ${donde}`,
        valores,
      ),
      this.dataSource.query(
        `SELECT ${COLUMNAS} FROM ${TABLAS} WHERE ${donde} ORDER BY g.estado = 'PROPUESTO' DESC, g.fecha DESC, g.id_castigo DESC
          LIMIT ${limite} OFFSET ${salto}`,
        valores,
      ),
    ])) as [Array<{ total: number; castigado: string; recuperado: string }>, CastigoFila[]];
    const { total, ...totales } = resumen;
    return {
      ...{ total, pagina, limite, totales },
      castigos: castigos.map((fila) => ({ ...fila, acciones: accionesDeCastigo(sesion, fila) })),
    };
  }

  uno(sesion: SesionCobros, id: string) {
    return this.vista(this.dataSource, sesion, id);
  }

  async vista(db: Db, sesion: SesionCobros, id: string) {
    const fila = await this.fila(db, id);
    return { ...fila, acciones: accionesDeCastigo(sesion, fila) };
  }

  async fila(db: Db, id: string): Promise<CastigoFila> {
    const [fila] = (await db.query(`SELECT ${COLUMNAS} FROM ${TABLAS} WHERE g.id_castigo = $1`, [
      exigirId(id, QUE),
    ])) as CastigoFila[];
    if (!fila) throw noEncontrado(QUE);
    return fila;
  }
}
