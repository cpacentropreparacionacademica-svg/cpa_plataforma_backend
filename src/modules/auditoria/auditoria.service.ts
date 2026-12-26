import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { exigirFecha } from '../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';

type Fila = Record<string, unknown>;

const FILTROS: Record<string, { sql: string; valido: RegExp }> = {
  desde: { sql: 'a.fecha >= $?::date', valido: /^\d{4}-\d{2}-\d{2}$/ },
  hasta: { sql: 'a.fecha < $?::date + 1', valido: /^\d{4}-\d{2}-\d{2}$/ },
  id_usuario: { sql: 'a.id_usuario = $?::bigint', valido: /^\d{1,18}$/ },
  accion: { sql: 'a.accion = $?', valido: /^[A-Z_]{3,40}$/ },
  tabla: { sql: 'a.tabla = $?', valido: /^[a-z_]+\.[a-z_]+$/ },
  registro: { sql: 'a.registro = $?', valido: /^[\w./-]{1,80}$/ },
  solicitud: { sql: 'a.solicitud = $?', valido: /^[A-Za-z0-9._:-]{1,128}$/ },
};

const COLUMNAS = `a.id_auditoria, a.fecha, a.origen, a.id_usuario, a.usuario,
  NULLIF(CONCAT_WS(' ', p.nombres, p.apellidos), '') AS nombre, a.ip, a.dispositivo, a.solicitud, a.operacion,
  a.accion, a.tabla, a.registro, a.detalle`;
const DESDE = `seguridad.auditoria a LEFT JOIN persona.persona p ON p.id_persona = a.id_usuario`;
const LIMITE_CONTEO = 10000;

/** Solo lectura: nada en la API escribe, corrige ni borra este registro. */
@Injectable()
export class AuditoriaService {
  constructor(private readonly dataSource: DataSource) {}

  async listar(query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const valores: unknown[] = [];
    const partes = ['true'];
    for (const [nombre, valor] of Object.entries(query)) {
      if (['page', 'limit', 'offset'].includes(nombre) || valor === '') continue;
      const filtro = Object.prototype.hasOwnProperty.call(FILTROS, nombre) ? FILTROS[nombre] : undefined;
      if (!filtro || typeof valor !== 'string' || !filtro.valido.test(valor)) {
        throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El filtro ${nombre.slice(0, 40)} no es válido.`, {
          code: 'PARAMETRO_INVALIDO',
          field: nombre.slice(0, 40),
        });
      }
      valores.push(nombre === 'desde' || nombre === 'hasta' ? exigirFecha(valor, nombre) : valor);
      partes.push(filtro.sql.replace('$?', `$${valores.length}`));
    }
    const where = partes.join(' AND ');
    const [[{ total }], filas] = (await Promise.all([
      // La tabla crece sin parar: pasado el tope basta con saber que hay más.
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total FROM (SELECT 1 FROM seguridad.auditoria a WHERE ${where} LIMIT ${LIMITE_CONTEO + 1}) t`,
        valores,
      ),
      this.dataSource.query(
        `SELECT ${COLUMNAS}, ARRAY(SELECT jsonb_object_keys(COALESCE(a.despues, a.antes, '{}'::jsonb)) ORDER BY 1) AS campos
           FROM ${DESDE} WHERE ${where} ORDER BY a.id_auditoria DESC LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Array<{ total: number }>, Fila[]];
    return {
      success: true,
      message: 'Registro de auditoría.',
      data: filas,
      total: Math.min(total, LIMITE_CONTEO),
      hay_mas_del_total: total > LIMITE_CONTEO,
      limit,
      offset,
    };
  }

  async obtener(id: string) {
    const [fila] = /^[1-9]\d{0,17}$/.test(id)
      ? ((await this.dataSource.query(
          `SELECT ${COLUMNAS}, a.antes, a.despues
             FROM ${DESDE} WHERE a.id_auditoria = $1`,
          [id],
        )) as Fila[])
      : [];
    if (fila) return fila;
    throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'No se encontró ese registro de auditoría.', {
      code: 'NO_ENCONTRADO',
    });
  }
}
