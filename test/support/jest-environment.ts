/**
 * Se ejecuta antes de cada archivo de pruebas (package.json → jest.setupFiles).
 *
 * Los scripts y ConfigModule completan las variables que falten con el `.env` del
 * proyecto, que puede apuntar a un entorno real. Dejarlas definidas, aunque sea vacías,
 * lo impide: la prueba usa lo que se le dio de forma explícita o falla.
 */
import { assertDisposableDatabase } from './disposable-database';

for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) process.env[name] ??= '';
// Sin base configurada, AppModule debe poder cargarse para las pruebas que no la usan.
process.env.PGPORT ||= '5432';
if (!process.env.PGHOST) process.env.PGPASSWORD ||= 'sin-base';
process.env.DATABASE_URL = '';
process.env.BACKUP_TARGET_DATABASE_URL = '';
process.env.REDIS_URL = '';
process.env.PGSSLMODE = 'disable';
process.env.NODE_ENV = 'test';
process.env.CORS_ORIGINS = 'http://localhost:5173';

if (process.env.PGHOST || process.env.PGDATABASE) assertDisposableDatabase();
