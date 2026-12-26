import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Fila } from '../../gestion/gestion.comun';
import { aTexto, aTextoONulo, CENTIMOS } from '../conciliacion.comun';
import { Lectura } from './lectura';
import { Comparado, Guardado, numerarOcurrencias } from './repetidos';

export interface ExtractoNuevo {
  idCuenta: string;
  huellaArchivo: string;
  desde: string;
  hasta: string;
  lectura: Lectura;
  nuevas: Comparado[];
  repetidas: number;
  descartadas: number;
  usuario: string;
}

@Injectable()
export class ExtractosRepository {
  async guardados(manager: EntityManager, idCuenta: string, desde: string, hasta: string): Promise<Guardado[]> {
    return (await manager.query(
      `SELECT id_movimiento_banco::text AS id, fecha::text, ${CENTIMOS('importe')} AS importe, huella, ocurrencia, ${CENTIMOS('saldo')} AS saldo
         FROM contabilidad.movimiento_banco
        WHERE id_cuenta_bancaria = $1 AND vigente AND fecha BETWEEN $2 AND $3 ORDER BY id_movimiento_banco`,
      [idCuenta, desde, hasta],
    )) as Guardado[];
  }

  async insertar(manager: EntityManager, e: ExtractoNuevo, guardados: Guardado[]): Promise<Fila> {
    const [extracto] = (await manager.query(
      `INSERT INTO contabilidad.extracto_bancario (numero, id_cuenta_bancaria, desde, hasta, saldo_inicial, saldo_final, huella_archivo,
              nuevas, repetidas, descartadas, subido_por)
       VALUES (infraestructura.fn_siguiente_numero('EX', $2::date), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id_extracto::text, numero, desde::text, hasta::text`,
      [
        e.idCuenta,
        e.desde,
        e.hasta,
        aTextoONulo(e.lectura.saldo_inicial),
        aTextoONulo(e.lectura.saldo_final),
        e.huellaArchivo,
        e.nuevas.length,
        e.repetidas,
        e.descartadas,
        e.usuario,
      ],
    )) as Fila[];
    const ocurrencias = numerarOcurrencias(e.nuevas, guardados);
    const filas = e.nuevas.map((m, i) => ({
      fecha: m.fecha,
      importe: aTexto(m.importe),
      referencia: m.referencia,
      detalle: m.detalle,
      saldo: aTextoONulo(m.saldo),
      huella: m.huella,
      ocurrencia: ocurrencias[i],
    }));
    await manager.query(
      `INSERT INTO contabilidad.movimiento_banco (id_extracto, id_cuenta_bancaria, fecha, importe, referencia, detalle, saldo, huella, ocurrencia)
       SELECT $1, $2, x.fecha, x.importe, x.referencia, x.detalle, x.saldo, x.huella, x.ocurrencia
         FROM ROWS FROM (json_to_recordset($3::json) AS (fecha date, importe numeric, referencia text, detalle text, saldo numeric,
              huella text, ocurrencia int)) WITH ORDINALITY AS x(fecha, importe, referencia, detalle, saldo, huella, ocurrencia, orden)
        ORDER BY x.orden`,
      [extracto.id_extracto, e.idCuenta, JSON.stringify(filas)],
    );
    return extracto;
  }

  async listar(manager: EntityManager, idCuenta: string): Promise<Fila[]> {
    return (await manager.query(
      `SELECT e.id_extracto::text, e.numero, e.desde::text, e.hasta::text, e.saldo_inicial::text, e.saldo_final::text, e.nuevas, e.repetidas,
              e.descartadas, e.estado, e.subido_en, NULLIF(CONCAT_WS(' ', p.nombres, p.apellidos), '') AS subido_por, e.anulado_en,
              NULLIF(CONCAT_WS(' ', a.nombres, a.apellidos), '') AS anulado_por, e.motivo_anulacion,
              (SELECT COUNT(*)::int FROM contabilidad.movimiento_banco m JOIN contabilidad.conciliacion_item i
                 ON i.id_movimiento_banco = m.id_movimiento_banco AND i.vigente WHERE m.id_extracto = e.id_extracto) AS conciliados
         FROM contabilidad.extracto_bancario e JOIN persona.persona p ON p.id_persona = e.subido_por
         LEFT JOIN persona.persona a ON a.id_persona = e.anulado_por
        WHERE e.id_cuenta_bancaria = $1 ORDER BY e.id_extracto DESC LIMIT 500`,
      [idCuenta],
    )) as Fila[];
  }

  async repetido(manager: EntityManager, idCuenta: string, huella: string): Promise<string | null> {
    const [fila] = (await manager.query(
      `SELECT numero FROM contabilidad.extracto_bancario WHERE id_cuenta_bancaria = $1 AND huella_archivo = $2 AND estado = 'VIGENTE' LIMIT 1`,
      [idCuenta, huella],
    )) as Array<{ numero: string }>;
    return fila?.numero ?? null;
  }
}
