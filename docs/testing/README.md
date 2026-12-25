# Pruebas

Las pruebas de integración escriben y borran datos. Por eso solo aceptan una base **desechable**: servidor en `localhost` y nombre que contenga `test`, `ci` o `desechable` como palabra (`cpa_test`, `cpa_ci`). Un túnel hacia un entorno real no cumple la segunda condición. No hay variable para saltarse la regla (`test/support/disposable-database.ts`).

Las pruebas no leen el `.env` del proyecto: hay que pasar la conexión de forma explícita. Sin base, las suites de integración **fallan**.

```bash
docker run -d --rm --name cpa-test-pg -p 127.0.0.1:55499:5432 \
  -e POSTGRES_DB=cpa_test -e POSTGRES_USER=cpa_test -e POSTGRES_PASSWORD=desechable postgres:17-alpine

export PGHOST=127.0.0.1 PGPORT=55499 PGDATABASE=cpa_test PGUSER=cpa_test PGPASSWORD=desechable PGSSLMODE=disable
yarn db:migrate:prod
yarn test:ci
docker stop cpa-test-pg
```

`test/limites-redis.spec.ts` necesita además `TEST_REDIS_URL=redis://127.0.0.1:<puerto>`; en CI es obligatoria y en local se informa como omitida.

Las cuentas que siembran las migraciones nacen bloqueadas. Una prueba que necesite entrar crea su usuario con `createTestUser` (`test/support/test-users.ts`, identificadores 9901xx en adelante) o pone una clave aleatoria con `setSeedUserPassword`.
