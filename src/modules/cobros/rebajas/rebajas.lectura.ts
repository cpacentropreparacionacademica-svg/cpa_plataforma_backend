import { Injectable } from '@nestjs/common';
import { Db, exigirId, instante, noEncontrado, nombreDe } from '../cobros.comun';
import { DOCUMENTO } from '../deudas/deudas.lectura';
import type { SesionCobros } from '../caja/sesion-cobros';

export interface RebajaFila {
  id: string;
  numero: string;
  fecha: string;
  registrada_en: string;
  alumno: { id: string; nombre: string };
  pedida_por: { id: string; nombre: string };
  id_partida: string;
  documento: string;
  concepto: string;
  importe: string;
  motivo: string;
  estado: 'POR_AUTORIZAR' | 'POR_REVISAR' | 'REVISADA' | 'RECHAZADA' | 'ANULADA';
  sobre_el_limite: boolean;
  autorizada_por: string | null;
  resuelta_motivo: string | null;
  revisada_por: string | null;
  fecha_contable: string | null;
  id_asiento: string | null;
  numero_asiento: string | null;
  /** El cobro en que se pidió, y si todavía espera el check: entonces se revisa con él. */
  cobro: { id: string; numero: string; estado: string; id_asiento: string | null } | null;
  version_fila: number;
}

const QUE = 'No se encontró la rebaja.';

@Injectable()
export class RebajaLectura {
  async fila(db: Db, id: string): Promise<RebajaFila> {
    const [fila] = (await db.query(
      `SELECT b.id_rebaja::text AS id, b.numero, b.fecha::text, ${instante('b.fecha_registro')} AS registrada_en,
              json_build_object('id', b.id_estudiante::text, 'nombre', ${nombreDe('a')}) AS alumno,
              json_build_object('id', b.id_usuario_creador::text, 'nombre', ${nombreDe('u')}) AS pedida_por,
              b.id_partida::text, ${DOCUMENTO('p.id_transaccion')} AS documento, COALESCE(t.glosa, '') AS concepto, b.importe::text, b.motivo, b.estado,
              b.sobre_el_limite, CASE WHEN b.autorizada_por IS NOT NULL THEN ${nombreDe('z')} END AS autorizada_por, b.resuelta_motivo,
              CASE WHEN b.revisada_por IS NOT NULL THEN ${nombreDe('v')} END AS revisada_por, b.fecha_contable::text,
              b.id_transaccion::text AS id_asiento, n.numero AS numero_asiento,
              CASE WHEN c.id_cobro IS NOT NULL THEN json_build_object('id', c.id_cobro::text, 'numero', c.numero, 'estado', c.estado,
                'id_asiento', c.id_transaccion::text) END AS cobro, b.version_registro AS version_fila
         FROM contabilidad.rebaja_deuda b JOIN contabilidad.partida_abierta p USING (id_partida)
         JOIN contabilidad.transaccion t ON t.id_transaccion = p.id_transaccion
         LEFT JOIN persona.persona a ON a.id_persona = b.id_estudiante LEFT JOIN persona.persona u ON u.id_persona = b.id_usuario_creador
         LEFT JOIN persona.persona z ON z.id_persona = b.autorizada_por LEFT JOIN persona.persona v ON v.id_persona = b.revisada_por
         LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = b.id_transaccion LEFT JOIN contabilidad.cobro_caja c ON c.id_cobro = b.id_cobro
        WHERE b.id_rebaja = $1`,
      [exigirId(id, QUE)],
    )) as RebajaFila[];
    if (!fila) throw noEncontrado(QUE);
    return fila;
  }

  async vista(db: Db, sesion: SesionCobros, id: string) {
    const fila = await this.fila(db, id);
    return { ...fila, acciones: accionesDeRebaja(sesion, fila) };
  }
}

/** Dentro de un cobro sin check no se revisa aparte. */
export const vaConSuCobro = (cobro: { estado: string } | null): boolean =>
  cobro !== null && ['POR_REVISAR', 'OBSERVADO'].includes(cobro.estado);

/** Los servicios lo vuelven a exigir. */
export function accionesDeRebaja(
  sesion: SesionCobros,
  { estado, alumno, pedida_por, cobro }: Pick<RebajaFila, 'estado' | 'alumno' | 'pedida_por' | 'cobro'>,
): string[] {
  const ajena = alumno.id !== sesion.idPersona;
  const otra = ajena && pedida_por.id !== sesion.idPersona;
  const suelta = !vaConSuCobro(cobro);
  const abierta = estado === 'POR_AUTORIZAR' || estado === 'POR_REVISAR';
  return (
    [
      ['APROBAR', estado === 'POR_AUTORIZAR' && otra && sesion.autorizaRebajas],
      ['REVISAR', estado === 'POR_REVISAR' && otra && suelta && sesion.revisa],
      [
        'RECHAZAR',
        otra &&
          ((estado === 'POR_AUTORIZAR' && sesion.autorizaRebajas) ||
            (estado === 'POR_REVISAR' && suelta && sesion.revisa)),
      ],
      [
        'ANULAR',
        ajena && suelta && ((estado === 'REVISADA' && sesion.revisa && sesion.revierte) || (abierta && sesion.revisa)),
      ],
    ] as Array<[string, boolean]>
  )
    .filter(([, si]) => si)
    .map(([accion]) => accion);
}
