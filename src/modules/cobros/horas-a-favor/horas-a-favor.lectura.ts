import { Injectable } from '@nestjs/common';
import type { SesionCobros } from '../caja/sesion-cobros';
import { Db, exigirId, instante, noEncontrado, nombreDe } from '../cobros.comun';
import { repartir } from './respaldo';

export interface HorasAFavorFila {
  id: string;
  numero: string;
  fecha: string;
  alumno: { id: string; nombre: string };
  paquete: { id: string; numero: string; nombre: string };
  minutos: number;
  valor: string;
  /** Al aprobarse: lo que bajó de la deuda del paquete y lo que quedó a favor. */
  a_deuda: string | null;
  /** Lo que se le había rebajado o castigado: no se devuelve. */
  perdonado: string | null;
  a_favor: string | null;
  motivo: string;
  estado: 'PROPUESTO' | 'APROBADO' | 'RECHAZADO' | 'ANULADO';
  pedido_por: { id: string; nombre: string };
  pedido_en: string;
  resuelto_por: string | null;
  resuelto_en: string | null;
  resuelto_motivo: string | null;
  motivo_anulacion: string | null;
  id_asiento: string | null;
  numero_asiento: string | null;
  version_fila: number;
}

/** Los servicios lo vuelven a exigir. */
export function accionesDeHoras(sesion: SesionCobros, { estado, alumno, pedido_por }: HorasAFavorFila): string[] {
  if (estado !== 'PROPUESTO' || !sesion.revisa) return [];
  return [alumno.id, pedido_por.id].includes(sesion.idPersona) ? [] : ['APROBAR', 'RECHAZAR'];
}

@Injectable()
export class HorasAFavorLectura {
  async vista(db: Db, sesion: SesionCobros, id: string) {
    const fila = await this.fila(db, id);
    const { estado, paquete, valor } = fila;
    const reparto = estado === 'PROPUESTO' ? await repartir(db, paquete.id, valor) : null;
    const previsto = reparto && {
      ...{ a_deuda: reparto.a_deuda, perdonado: reparto.perdonado, a_favor: reparto.a_favor },
      pendientes: reparto.pendientes,
    };
    return { ...fila, previsto, acciones: accionesDeHoras(sesion, fila) };
  }

  async fila(db: Db, id: string): Promise<HorasAFavorFila> {
    const que = 'No se encontró ese documento.';
    const [fila] = (await db.query(
      `SELECT h.id_horas_a_favor::text AS id, h.numero, h.fecha::text, json_build_object('id', h.id_estudiante::text, 'nombre', ${nombreDe('a')}) AS alumno,
              json_build_object('id', q.id_paquete_alumno::text, 'numero', q.numero, 'nombre', q.nombre) AS paquete, h.minutos, h.valor::text,
              h.a_deuda::text, CASE WHEN h.a_deuda IS NOT NULL THEN h.perdonado::text END AS perdonado, (h.valor - h.a_deuda - h.perdonado)::text AS a_favor, h.motivo, h.estado,
              json_build_object('id', h.id_usuario_creador::text, 'nombre', ${nombreDe('u')}) AS pedido_por, ${instante('h.fecha_registro')} AS pedido_en,
              CASE WHEN h.resuelto_por IS NOT NULL THEN ${nombreDe('v')} END AS resuelto_por, ${instante('h.resuelto_en')} AS resuelto_en, h.resuelto_motivo,
              h.motivo_anulacion, h.id_transaccion::text AS id_asiento, n.numero AS numero_asiento, h.version_registro AS version_fila
         FROM contabilidad.horas_a_favor h JOIN contabilidad.paquete_alumno q USING (id_paquete_alumno)
         LEFT JOIN persona.persona a ON a.id_persona = h.id_estudiante LEFT JOIN persona.persona u ON u.id_persona = h.id_usuario_creador
         LEFT JOIN persona.persona v ON v.id_persona = h.resuelto_por LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = h.id_transaccion
        WHERE h.id_horas_a_favor = $1`,
      [exigirId(id, que)],
    )) as HorasAFavorFila[];
    if (!fila) throw noEncontrado(que);
    return fila;
  }
}
