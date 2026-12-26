import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { SENSITIVE_FIELDS } from '../security/sensitive-fields';
import { ResourceConfig } from '../../modules/resource-registry';

export interface TableColumnMetadata {
  columnName: string;
  isNullable: boolean;
  dataType: string;
  /** La base asigna un valor si no se envía (DEFAULT o identidad). */
  hasDefault: boolean;
}

@Injectable()
export class ResourceMetadataService {
  private readonly cache = new Map<string, TableColumnMetadata[]>();

  constructor(private readonly dataSource: DataSource) {}

  /** Dentro de una transacción se pasa su `manager`: pedir otra conexión con una ya tomada agota el grupo. */
  async getColumns(
    resource: ResourceConfig,
    db: Pick<EntityManager, 'query'> = this.dataSource,
  ): Promise<TableColumnMetadata[]> {
    const key = `${resource.schema}.${resource.tableName}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const rows = await db.query(
      `SELECT column_name AS "columnName", is_nullable AS "isNullable", data_type AS "dataType",
              (column_default IS NOT NULL OR is_identity = 'YES') AS "hasDefault"
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [resource.schema, resource.tableName],
    ) as Array<{ columnName: string; isNullable: string; dataType: string; hasDefault: boolean }>;

    // Una columna sensible no existe para el CRUD: ni se filtra, ni se ordena, ni se escribe.
    const columns = rows.filter((row) => !SENSITIVE_FIELDS.has(row.columnName)).map((row) => ({
      columnName: row.columnName,
      isNullable: row.isNullable === 'YES',
      dataType: row.dataType,
      hasDefault: row.hasDefault,
    }));

    this.cache.set(key, columns);
    return columns;
  }

  async getColumnNames(
    resource: ResourceConfig,
    db: Pick<EntityManager, 'query'> = this.dataSource,
  ): Promise<Set<string>> {
    const columns = await this.getColumns(resource, db);
    return new Set(columns.map((column) => column.columnName));
  }
}
