import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { parametro } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { Db, instante, noEncontrado, nombreDe } from '../cobros.comun';
import { normalizarReferencia } from '../dominio/cuadre';
import type { CorregirTotalQrDto } from './pagos-qr.dto';
import { bloquear, pagoDe } from './reparto-qr';

export interface PagoQr {
  referencia: string;
  total: string;
  /** Falso: nadie escribió el total y se toma lo declarado. */
  total_escrito: boolean;
  asignado: string;
  disponible: string;
  partes: Array<{ documento: string; tipo: string; id: string; importe: string; estado: string; de: string }>;
  correccion: { por: string; en: string; motivo: string } | null;
}

/** Cada documento que usa un pago: qué es, de quién y en qué va. */
const PARTES = `SELECT json_agg(json_build_object('documento', p.documento, 'tipo', x.tipo, 'id', x.id, 'importe', p.importe::text,
      'estado', x.estado, 'de', x.de) ORDER BY p.fecha_registro, p.documento)
  FROM contabilidad.pago_qr_parte p CROSS JOIN LATERAL (
    SELECT 'DECLARACION' AS tipo, d.id_declaracion::text AS id, d.estado, (
             SELECT string_agg(${nombreDe('a')}, ', ' ORDER BY a.id_persona) FROM contabilidad.declaracion_alumno l
               JOIN persona.persona a ON a.id_persona = l.id_estudiante
              WHERE l.id_declaracion = d.id_declaracion AND l.version = d.version AND l.qr > 0) AS de
      FROM contabilidad.declaracion_cobro d WHERE d.numero = p.documento
    UNION ALL SELECT 'PAQUETE', k.id_paquete_alumno::text, k.estado, ${nombreDe('a')}
      FROM contabilidad.paquete_alumno k JOIN persona.persona a ON a.id_persona = k.id_estudiante WHERE k.numero = p.documento
    UNION ALL SELECT 'COBRO', b.id_cobro::text, b.estado, ${nombreDe('a')}
      FROM contabilidad.cobro_caja b LEFT JOIN persona.persona a ON a.id_persona = b.id_estudiante WHERE b.numero = p.documento
    UNION ALL SELECT 'RECIBO', r.id_recibo::text, 'CONFIRMADO', ${nombreDe('a')}
      FROM contabilidad.recibo_cobro r LEFT JOIN persona.persona_tutor t USING (id_tutor)
      JOIN persona.persona a ON a.id_persona = COALESCE(r.id_estudiante, t.id_persona) WHERE r.numero = p.documento) x
 WHERE p.referencia = q.referencia`;

const CONSULTA = `SELECT q.referencia, q.monto::text AS total, q.monto_escrito AS total_escrito, s.asignado::text,
    (q.monto - s.asignado)::text AS disponible, (${PARTES}) AS partes,
    CASE WHEN q.corregido_por IS NOT NULL THEN json_build_object('por', ${nombreDe('c')}, 'en', ${instante('q.corregido_en')},
      'motivo', q.motivo_correccion) END AS correccion
  FROM contabilidad.pago_qr q LEFT JOIN persona.persona c ON c.id_persona = q.corregido_por
  CROSS JOIN LATERAL (SELECT SUM(p.importe) AS asignado, COUNT(*) AS documentos FROM contabilidad.pago_qr_parte p
                       WHERE p.referencia = q.referencia) s`;

/** Los pagos por QR, cada uno con todos los documentos entre los que se repartió. */
@Injectable()
export class PagosQrService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
  ) {}

  async listar(query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const partes = ['true'];
    const valores: unknown[] = [];
    for (const [nombre, valor] of Object.entries(query)) {
      if (['page', 'limit', 'offset'].includes(nombre) || valor === '') continue;
      if (nombre === 'referencia') {
        valores.push(normalizarReferencia(String(valor)).slice(0, 80));
        partes.push(`strpos(q.referencia, $${valores.length}) > 0`);
      } else if (nombre === 'repartidos' && valor === 'SI') partes.push('s.documentos > 1');
      else if (nombre === 'con_saldo' && valor === 'SI') partes.push('q.monto > s.asignado');
      else throw parametro(nombre.slice(0, 40), `El filtro ${nombre.slice(0, 40)} no es válido aquí.`);
    }
    const donde = `WHERE ${partes.join(' AND ')}`;
    const [[{ total }], pagos] = (await Promise.all([
      this.dataSource.query(`SELECT COUNT(*)::int AS total FROM (${CONSULTA} ${donde}) x`, valores),
      this.dataSource.query(
        `${CONSULTA} ${donde} ORDER BY q.fecha_registro DESC, q.referencia LIMIT ${Math.min(limit, 100)} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Array<{ total: number }>, PagoQr[]];
    return { total, pagos };
  }

  async uno(referencia: string, db: Db = this.dataSource): Promise<PagoQr> {
    const clave = normalizarReferencia(referencia);
    const pago = (await this.de(db, [clave])).get(clave);
    if (!pago) throw noEncontrado('Ningún documento vigente usa ese comprobante de QR.');
    return pago;
  }

  /** Con la referencia normalizada como llave. */
  async de(db: Db, referencias: string[]): Promise<Map<string, PagoQr>> {
    const claves = [...new Set(referencias.map(normalizarReferencia))];
    if (!claves.length) return new Map();
    const pagos = (await db.query(`${CONSULTA} WHERE q.referencia = ANY ($1::text[])`, [claves])) as PagoQr[];
    return new Map(pagos.map((pago) => [pago.referencia, pago]));
  }

  /** Lo hace contabilidad mirando el banco. Nunca por debajo de lo que ya usan sus documentos. */
  corregir(idPersona: string, referencia: string, cuerpo: CorregirTotalQrDto, solicitud: SolicitudIdempotente) {
    const clave = normalizarReferencia(referencia);
    return this.idempotencia.ejecutar('pago-qr.corregir', solicitud, { clave, ...cuerpo }, async (manager) => {
      await bloquear(manager, [clave]);
      const pago = await pagoDe(manager, clave);
      if (!pago) throw noEncontrado('Ningún documento vigente usa ese comprobante de QR.');
      const [total, asignado] = [aCentavos(cuerpo.total), aCentavos(pago.asignado)];
      if (total < asignado) {
        throw new ErrorNegocio(
          HttpStatus.CONFLICT,
          `De ese pago ya se usan Bs ${pago.asignado} (${pago.documentos.join(', ')}). Observa o anula primero lo que sobra.`,
          { code: 'QR_EXCEDE_DISPONIBLE', field: 'total', datos: { asignado: pago.asignado } },
        );
      }
      await manager.query(
        `UPDATE contabilidad.pago_qr
            SET monto = $2, monto_escrito = true, corregido_por = $3, corregido_en = now(), motivo_correccion = $4 WHERE referencia = $1`,
        [clave, aImporte(total), idPersona, cuerpo.motivo],
      );
      return this.uno(clave, manager);
    });
  }
}
