import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ResourceConfig } from '../../modules/resource-registry';
import { quoteIdentifier, quoteTable } from '../utils/sql.util';
import { busquedaPorPersona, textoBuscado } from './busqueda-persona';
import { columnasLeidas } from './columnas-leidas';
import { condicionDeBusqueda, filtrosFijos, textoDeBusqueda } from './filtros-de-lista';
import { ResourceMetadataService } from '../services/resource-metadata.service';
import { columnaDeAutor, leerPaginacion, prepararPayload } from '../utils/payload-columnas.util';
import { toHttpDatabaseException } from '../utils/database-error.util';
import { stripSensitiveFields } from '../security/sensitive-fields';

const CONTROL_QUERY_FIELDS = new Set(['page', 'limit', 'offset', 'search', 'orderBy', 'orderDir']);

/**
 * Normaliza lo que devuelve `manager.query`.
 *
 * TypeORM no entrega la misma forma para toda sentencia con RETURNING: en un
 * `INSERT` devuelve el arreglo de filas, pero en un `UPDATE` devuelve
 * `[filas, cantidadAfectada]`. Sin normalizar, `rows[0]` de un update era el
 * arreglo completo en vez de la fila, con dos consecuencias silenciosas:
 *   * la respuesta HTTP salía con `data` anidado (`[[{...}]]` en batch);
 *   * en los recursos hijos de persona, `id_persona` se leía del arreglo y salía
 *     `undefined`, así que los campos de la persona base (nombres, apellidos,
 *     teléfono, email) nunca llegaban a actualizarse ni a devolverse.
 */
function toRows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return stripSensitiveFields(result[0] as Record<string, unknown>[]);
  }
  return stripSensitiveFields(result as Record<string, unknown>[]);
}

/** Formas equivalentes de un mismo estado, ya sea en texto o en boolean. */
function statusFilterVariants(value: string): string[] {
  const normalized = value.trim().toLowerCase();
  if (['activo', 'active', 'true', 't'].includes(normalized)) return ['activo', 'active', 'true', 't'];
  if (['inactivo', 'inactive', 'false', 'f'].includes(normalized)) return ['inactivo', 'inactive', 'false', 'f'];
  return [normalized];
}

export interface ListResult {
  count: number;
  rows: Record<string, unknown>[];
  limit: number;
  offset: number;
}

// Recursos "hijos" de persona (estudiante, tutor, usuario): esquema/tabla de la persona base
// y columnas editables que se exponen en lectura y se aceptan en update. Ninguna de estas
// columnas existe en las tablas hijas, por lo que el split de payload es inequívoco.
const PERSONA_JOIN_SCHEMA = 'persona';
const PERSONA_JOIN_TABLE = 'persona';
const PERSONA_JOIN_COLUMNS = ['nombres', 'apellidos', 'telefono', 'fecha_nacimiento', 'email'] as const;
const PERSONA_METADATA_RESOURCE = { schema: PERSONA_JOIN_SCHEMA, tableName: PERSONA_JOIN_TABLE } as ResourceConfig;

/** Lo que se hace antes y después de guardar, en la misma transacción. */
export type Envoltura = <T>(manager: EntityManager, guardar: () => Promise<T>) => Promise<T>;

@Injectable()
export class CrudRepository {
  constructor(private readonly dataSource: DataSource, private readonly metadata: ResourceMetadataService) {}

  async create(resource: ResourceConfig, payload: Record<string, unknown>, authUserId?: string, rodear?: Envoltura): Promise<Record<string, unknown>> {
    try {
      if (rodear) {
        return await this.dataSource.transaction((manager) => rodear(manager, () => this.insertOne(manager, resource, payload, authUserId)));
      }
      return await this.insertOne(this.dataSource.manager, resource, payload, authUserId);
    } catch (error) {
      const httpException = toHttpDatabaseException(error);
      if (httpException) throw httpException;
      throw error;
    }
  }

  async createMany(resource: ResourceConfig, payloads: Record<string, unknown>[], authUserId?: string, rodear?: Envoltura): Promise<Record<string, unknown>[]> {
    if (!Array.isArray(payloads) || payloads.length === 0) {
      throw new BadRequestException('Envía al menos un registro.');
    }

    if (payloads.length > 200) {
      throw new BadRequestException('No se pueden enviar más de 200 registros a la vez.');
    }

    try {
      return await this.dataSource.transaction(async (manager) => {
        const guardar = async () => {
          const rows: Record<string, unknown>[] = [];
          for (const payload of payloads) {
            rows.push(await this.insertOne(manager, resource, payload, authUserId));
          }
          return rows;
        };
        return rodear ? rodear(manager, guardar) : guardar();
      });
    } catch (error) {
      const httpException = toHttpDatabaseException(error);
      if (httpException) throw httpException;
      throw error;
    }
  }

  async update(resource: ResourceConfig, idValues: Record<string, unknown>, payload: Record<string, unknown>, authUserId?: string, rodear?: Envoltura): Promise<Record<string, unknown>> {
    try {
      // El update de un recurso hijo de persona toca dos tablas (hijo + persona): se
      // ejecuta en una transacción para que ambos cambios sean atómicos.
      if (resource.personaJoin || rodear) {
        return await this.dataSource.transaction((manager) => {
          const guardar = () => this.updateOne(manager, resource, idValues, payload, authUserId);
          return rodear ? rodear(manager, guardar) : guardar();
        });
      }
      return await this.updateOne(this.dataSource.manager, resource, idValues, payload, authUserId);
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      const httpException = toHttpDatabaseException(error);
      if (httpException) throw httpException;
      throw error;
    }
  }

  async updateMany(
    resource: ResourceConfig,
    items: Array<{ ids: Record<string, unknown>; data: Record<string, unknown> }>,
    authUserId?: string,
    rodear?: Envoltura,
  ): Promise<Record<string, unknown>[]> {
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('Envía al menos un registro.');
    }

    if (items.length > 200) {
      throw new BadRequestException('No se pueden enviar más de 200 registros a la vez.');
    }

    try {
      return await this.dataSource.transaction(async (manager) => {
        const guardar = async () => {
          const rows: Record<string, unknown>[] = [];
          for (const item of items) {
            rows.push(await this.updateOne(manager, resource, item.ids, item.data, authUserId));
          }
          return rows;
        };
        return rodear ? rodear(manager, guardar) : guardar();
      });
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      const httpException = toHttpDatabaseException(error);
      if (httpException) throw httpException;
      throw error;
    }
  }

  async get(
    resource: ResourceConfig,
    idValues: Record<string, unknown>,
    db: Pick<EntityManager, 'query'> = this.dataSource,
  ): Promise<Record<string, unknown>> {
    const table = quoteTable(resource.schema, resource.tableName);

    if (resource.personaJoin) {
      const where = this.buildWhereSql(resource, idValues, 1, 'c');
      const rows = toRows(await db.query(
        `SELECT c.*, ${this.personaSelectColumns(resource)} FROM ${table} c ${this.personaJoinClause(resource)} WHERE ${where.sql} LIMIT 1`,
        where.values,
      ));
      if (!rows[0]) throw new NotFoundException('No se encontró el registro.');
      return rows[0];
    }

    const where = this.buildWhereSql(resource, idValues, 1);
    const rows = toRows(await db.query(`SELECT ${columnasLeidas(resource)} FROM ${table} WHERE ${where.sql} LIMIT 1`, where.values));
    if (!rows[0]) throw new NotFoundException('No se encontró el registro.');
    return rows[0];
  }

  async list(resource: ResourceConfig, query: Record<string, unknown>): Promise<ListResult> {
    const columnNames = await this.metadata.getColumnNames(resource);
    const table = quoteTable(resource.schema, resource.tableName);
    // Cuando el recurso es hijo de persona, la tabla hija se aliasa como "c" para poder
    // unir la persona base ("p"); las columnas del hijo deben cualificarse para evitar
    // ambigüedad (p. ej. id_persona/estado_registro existen en ambas tablas).
    const alias = resource.personaJoin ? 'c' : '';
    const qualify = (column: string) => (alias ? `${alias}.${quoteIdentifier(column)}` : quoteIdentifier(column));
    // Los aliases lógicos, por ejemplo infraestructura/aula, pueden imponer filtros
    // no editables por frontend. Esto evita exponer salas cuando la pantalla pide aulas.
    const effectiveQuery: Record<string, unknown> = { ...query, ...filtrosFijos(resource, query) };
    const { limit, offset } = leerPaginacion(effectiveQuery);
    const filters: string[] = [];
    const values: unknown[] = [];

    for (const [key, value] of Object.entries(effectiveQuery)) {
      if (CONTROL_QUERY_FIELDS.has(key) || value === undefined || value === null || value === '') continue;
      if (!columnNames.has(key)) continue;

      // estado_registro no tiene un único tipo en el esquema: en unas tablas es
      // texto ('Activo', 'ACTIVO', 'activo') y en otras boolean (persona_estudiante,
      // producto_educativo...). El frontend siempre envía el texto. Comparar sobre
      // ::text contra la lista de equivalentes cubre ambas formas: sin el cast,
      // lower(boolean) ni siquiera existe y el listado fallaba al filtrar por estado.
      if (key === 'estado_registro' && typeof value === 'string') {
        values.push(statusFilterVariants(value));
        filters.push(`LOWER(${qualify(key)}::text) = ANY($${values.length}::text[])`);
        continue;
      }

      values.push(value);
      filters.push(`${qualify(key)} = $${values.length}`);
    }

    const buscado = resource.personaJoin ? textoBuscado(effectiveQuery.search) : '';
    if (buscado) {
      values.push(buscado);
      filters.push(busquedaPorPersona(columnNames, `$${values.length}`));
    }

    const texto = textoDeBusqueda(resource, query);
    if (texto) {
      values.push(texto);
      filters.push(condicionDeBusqueda(resource.buscarEn as string[], `$${values.length}`));
    }

    const whereSql = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
    const orderBy = typeof effectiveQuery.orderBy === 'string' && columnNames.has(effectiveQuery.orderBy) ? effectiveQuery.orderBy : resource.primaryKeys[0];
    const orderDir = String(effectiveQuery.orderDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    const selectColumns = resource.personaJoin ? `c.*, ${this.personaSelectColumns(resource)}` : columnasLeidas(resource);
    const fromSql = resource.personaJoin ? `${table} c ${this.personaJoinClause(resource)}` : `${table}`;
    // Contar no necesita a la persona base, salvo que se busque por su nombre.
    const countFromSql = buscado || !resource.personaJoin ? fromSql : `${table} c`;

    const countRows = await this.dataSource.query(`SELECT COUNT(*)::int AS count FROM ${countFromSql} ${whereSql}`, values) as Array<{ count: number }>;
    const rows = toRows(await this.dataSource.query(
      `SELECT ${selectColumns} FROM ${fromSql} ${whereSql} ORDER BY ${qualify(orderBy)} ${orderDir} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset],
    ));

    return { count: countRows[0]?.count || 0, rows, limit, offset };
  }

  private async insertOne(
    manager: EntityManager,
    resource: ResourceConfig,
    payload: Record<string, unknown>,
    authUserId?: string,
  ): Promise<Record<string, unknown>> {
    const columns = await this.metadata.getColumns(resource, manager);
    const cleanPayload = prepararPayload(resource, { ...payload, ...(resource.defaultCreateValues || {}) }, columns, 'crear');
    const autor = columnaDeAutor(columns);
    if (authUserId && autor) cleanPayload[autor] = authUserId;

    if (Object.keys(cleanPayload).length === 0) {
      throw new BadRequestException('No existen campos válidos para crear el registro.');
    }

    const fields = Object.keys(cleanPayload);
    const table = quoteTable(resource.schema, resource.tableName);
    const columnsSql = fields.map(quoteIdentifier).join(', ');
    const placeholders = fields.map((_, index) => `$${index + 1}`).join(', ');
    const values = fields.map((field) => cleanPayload[field]);

    const rows = toRows(await manager.query(
      `INSERT INTO ${table} (${columnsSql}) VALUES (${placeholders}) RETURNING *`,
      values,
    ));

    return rows[0];
  }

  private async updateOne(
    manager: EntityManager,
    resource: ResourceConfig,
    idValues: Record<string, unknown>,
    payload: Record<string, unknown>,
    authUserId?: string,
  ): Promise<Record<string, unknown>> {
    if (resource.personaJoin) {
      return this.updatePersonaChild(manager, resource, idValues, payload, authUserId);
    }

    const columnNames = await this.metadata.getColumnNames(resource, manager);
    const cleanPayload = prepararPayload(resource, payload, await this.metadata.getColumns(resource, manager), 'actualizar');

    for (const primaryKey of resource.primaryKeys) {
      delete cleanPayload[primaryKey];
    }

    if (authUserId && columnNames.has('id_usuario_modificacion') && cleanPayload.id_usuario_modificacion === undefined) {
      cleanPayload.id_usuario_modificacion = authUserId;
    }

    if (columnNames.has('fecha_modificacion') && cleanPayload.fecha_modificacion === undefined) {
      cleanPayload.fecha_modificacion = new Date();
    }

    if (Object.keys(cleanPayload).length === 0) {
      throw new BadRequestException('No existen campos válidos para actualizar el registro.');
    }

    const fields = Object.keys(cleanPayload);
    const table = quoteTable(resource.schema, resource.tableName);
    const setSql = fields.map((field, index) => `${quoteIdentifier(field)} = $${index + 1}`).join(', ');
    const values = fields.map((field) => cleanPayload[field]);
    const where = this.buildWhereSql(resource, idValues, values.length + 1);

    const rows = toRows(await manager.query(
      `UPDATE ${table} SET ${setSql} WHERE ${where.sql} RETURNING *`,
      [...values, ...where.values],
    ));

    if (!rows[0]) throw new NotFoundException('No se encontró el registro.');
    return rows[0];
  }

  /**
   * Update de un recurso hijo de persona (estudiante, tutor, usuario). Divide el payload:
   * los campos de persona (nombres, apellidos, etc.) actualizan persona.persona; el resto,
   * la tabla hija. Ambos writes ocurren con el mismo `manager` (transacción). Devuelve el
   * registro hijo combinado con los datos actuales de persona.
   */
  private async updatePersonaChild(
    manager: EntityManager,
    resource: ResourceConfig,
    idValues: Record<string, unknown>,
    payload: Record<string, unknown>,
    authUserId?: string,
  ): Promise<Record<string, unknown>> {
    const childColumns = await this.metadata.getColumnNames(resource, manager);
    const childClean = prepararPayload(resource, payload, await this.metadata.getColumns(resource, manager), 'actualizar');
    for (const primaryKey of resource.primaryKeys) {
      delete childClean[primaryKey];
    }

    // Campos de persona presentes en el payload. No se solapan con columnas del hijo.
    const personaPayload = Object.fromEntries(
      PERSONA_JOIN_COLUMNS.filter((column) => !childColumns.has(column)).map((column) => [column, payload[column]]),
    );
    const personaClean = prepararPayload(
      PERSONA_METADATA_RESOURCE,
      personaPayload,
      await this.metadata.getColumns(PERSONA_METADATA_RESOURCE, manager),
      'actualizar',
    );

    const hasChildChanges = Object.keys(childClean).length > 0;
    const hasPersonaChanges = Object.keys(personaClean).length > 0;
    if (!hasChildChanges && !hasPersonaChanges) {
      throw new BadRequestException('No existen campos válidos para actualizar el registro.');
    }

    const table = quoteTable(resource.schema, resource.tableName);

    // Actualiza (o localiza) la fila hija para conocer el id_persona y devolver el registro.
    let childRow: Record<string, unknown> | undefined;
    if (hasChildChanges) {
      if (authUserId && childColumns.has('id_usuario_modificacion') && childClean.id_usuario_modificacion === undefined) {
        childClean.id_usuario_modificacion = authUserId;
      }
      if (childColumns.has('fecha_modificacion') && childClean.fecha_modificacion === undefined) {
        childClean.fecha_modificacion = new Date();
      }
      const fields = Object.keys(childClean);
      const setSql = fields.map((field, index) => `${quoteIdentifier(field)} = $${index + 1}`).join(', ');
      const values = fields.map((field) => childClean[field]);
      const where = this.buildWhereSql(resource, idValues, values.length + 1);
      const rows = toRows(await manager.query(`UPDATE ${table} SET ${setSql} WHERE ${where.sql} RETURNING *`, [...values, ...where.values]));
      childRow = rows[0];
    } else {
      const where = this.buildWhereSql(resource, idValues, 1);
      const rows = toRows(await manager.query(`SELECT * FROM ${table} WHERE ${where.sql} LIMIT 1`, where.values));
      childRow = rows[0];
    }

    if (!childRow) throw new NotFoundException('No se encontró el registro.');

    const idPersona = childRow[resource.personaJoin!.personaFkColumn];
    const personaTable = quoteTable(PERSONA_JOIN_SCHEMA, PERSONA_JOIN_TABLE);

    if (hasPersonaChanges && idPersona !== undefined && idPersona !== null) {
      const personaColumns = await this.metadata.getColumnNames(PERSONA_METADATA_RESOURCE, manager);
      if (authUserId && personaColumns.has('id_usuario_modificacion')) personaClean.id_usuario_modificacion = authUserId;
      if (personaColumns.has('fecha_modificacion')) personaClean.fecha_modificacion = new Date();

      const fields = Object.keys(personaClean).filter((field) => personaColumns.has(field));
      const setSql = fields.map((field, index) => `${quoteIdentifier(field)} = $${index + 1}`).join(', ');
      const values = fields.map((field) => personaClean[field]);
      await manager.query(
        `UPDATE ${personaTable} SET ${setSql} WHERE ${quoteIdentifier('id_persona')} = $${values.length + 1}`,
        [...values, idPersona],
      );
    }

    return this.get(resource, idValues, manager);
  }

  /**
   * Columnas de la persona base que acompañan a todo recurso hijo en get/list.
   * Además de las columnas crudas se expone `nombre_completo`, porque las
   * pantallas identifican al estudiante/tutor por su nombre y no por el id.
   */
  private personaSelectColumns(resource: ResourceConfig): string {
    const columns = PERSONA_JOIN_COLUMNS.map((column) => `p.${quoteIdentifier(column)}`);
    columns.push(`NULLIF(TRIM(CONCAT_WS(' ', p.${quoteIdentifier('nombres')}, p.${quoteIdentifier('apellidos')})), '') AS ${quoteIdentifier('nombre_completo')}`);
    for (const [nombre, sql] of Object.entries(resource.columnasCalculadas ?? {})) columns.push(`${sql} AS ${quoteIdentifier(nombre)}`);
    return columns.join(', ');
  }

  private personaJoinClause(resource: ResourceConfig): string {
    const personaTable = quoteTable(PERSONA_JOIN_SCHEMA, PERSONA_JOIN_TABLE);
    const fkColumn = quoteIdentifier(resource.personaJoin!.personaFkColumn);
    return `LEFT JOIN ${personaTable} p ON p.${quoteIdentifier('id_persona')} = c.${fkColumn}`;
  }

  private buildWhereSql(resource: ResourceConfig, idValues: Record<string, unknown>, startIndex: number, alias?: string): { sql: string; values: unknown[] } {
    const values: unknown[] = [];
    const clauses = resource.primaryKeys.map((primaryKey, index) => {
      const value = idValues[primaryKey];
      if (value === undefined || value === null || value === '') {
        throw new BadRequestException(`El identificador ${primaryKey} es obligatorio.`);
      }
      values.push(value);
      const column = alias ? `${alias}.${quoteIdentifier(primaryKey)}` : quoteIdentifier(primaryKey);
      return `${column} = $${startIndex + index}`;
    });

    return { sql: clauses.join(' AND '), values };
  }
}
