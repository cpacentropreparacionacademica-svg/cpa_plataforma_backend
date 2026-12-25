/**
 * Freno único: ninguna prueba toca una base que no sea desechable.
 *
 * Que el servidor sea local no alcanza: un túnel SSH hacia producción también se ve como
 * `localhost`. Por eso además se exige que el NOMBRE de la base declare para qué es
 * (`cpa_test`, `cpa_ci`, `algo_test_2`...), cosa que una base real no cumple.
 * No hay variable para saltarse esta regla.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const DISPOSABLE_NAME = /(^|_)(test|ci|desechable)(_|$)/i;

export function assertDisposableDatabase(env: NodeJS.ProcessEnv = process.env): void {
  const host = String(env.PGHOST || '')
    .trim()
    .toLowerCase();
  const database = String(env.PGDATABASE || '').trim();

  if (!host || !database || !env.PGUSER || !env.PGPASSWORD) {
    throw new Error(
      'Esta prueba necesita PostgreSQL 17 migrado. Define PGHOST, PGPORT, PGDATABASE, PGUSER y PGPASSWORD ' +
        'de una base desechable (docs/testing/README.md).',
    );
  }
  if (!LOCAL_HOSTS.has(host) || !DISPOSABLE_NAME.test(database)) {
    throw new Error(
      `Prueba detenida: "${database}" en "${host}" no es una base desechable. ` +
        'Usa un servidor local y un nombre que contenga test, ci o desechable, por ejemplo cpa_test.',
    );
  }
}
