import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Client } from 'pg';

const MIGRACIONES = path.resolve(__dirname, '../../docs/db/migrations');

/** Deja la base como estaba antes de la migración `hasta` (sin incluirla), y sin las de `omitir`. */
export async function migrarHastaAntesDe(cliente: Client, hasta: string, omitir?: RegExp): Promise<void> {
  await cliente.query(`CREATE SCHEMA infraestructura;
    CREATE TABLE infraestructura.schema_migrations (id bigserial PRIMARY KEY, filename text NOT NULL UNIQUE,
      checksum text NOT NULL, executed_at timestamptz NOT NULL DEFAULT now())`);
  for (const archivo of readdirSync(MIGRACIONES).sort()) {
    if (!archivo.endsWith('.sql') || archivo >= hasta || omitir?.test(archivo)) continue;
    const sql = readFileSync(path.join(MIGRACIONES, archivo), 'utf8');
    await cliente.query('BEGIN');
    await cliente.query(sql);
    await cliente.query(`INSERT INTO infraestructura.schema_migrations (filename, checksum) VALUES ($1, $2)`, [
      archivo,
      createHash('sha256').update(sql).digest('hex'),
    ]);
    await cliente.query('COMMIT');
  }
}
