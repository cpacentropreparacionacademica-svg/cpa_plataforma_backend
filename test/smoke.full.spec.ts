import 'reflect-metadata';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import helmet from 'helmet';
import request from 'supertest';
import type { Response as SupertestResponse } from 'supertest';
import { ClassSerializerInterceptor, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { RESOURCES } from '../src/modules/resource-registry';
import { deleteSmokeAsientos } from './smoke-accounting-cleanup';
import { assertSmokeTargetIsLocal } from './smoke-db-guard';

const officialUtils = require('../scripts/official-user-utils');

type HttpMethod = 'get' | 'post' | 'put' | 'patch';

type CriticalRoute = {
  name: string;
  url: string;
  minRows?: number;
};

const EXPECTED_OFFICIAL_GROUP_CODES = [
  '1',
  '1.1',
  '1.1.01',
  '1.1.02',
  '1.1.02.01',
  '1.1.02.02',
  '1.1.08',
  '1.2',
  '1.2.01',
  '1.2.02',
  '2',
  '2.1',
  '2.1.02',
  '2.1.03',
  '2.1.04',
  '2.1.06',
  '2.2',
  '2.2.01',
  '3',
  '3.1',
  '3.4',
  '3.5',
  '4',
  '4.1',
  '4.1.01',
  '4.1.02',
  '4.1.03',
  '4.1.04',
  // Activada por la migración 027 para las ventas del punto de venta.
  '4.1.05',
  '4.1.07',
  '4.2',
  '4.2.01',
  '4.2.02',
  '5',
  '5.1',
  '5.2',
  '5.3',
  '5.4',
  '5.5',
  '5.16',
  '5.6',
  // Activada por la migración 027 para el costo de lo vendido en tienda.
  '5.7',
];

const EXPECTED_OFFICIAL_ACCOUNT_CODES = [
  '1.1.01.001',
  '1.1.01.002',
  '1.1.01.003',
  '1.1.01.013',
  '1.1.02.01.001',
  '1.1.02.02.001',
  '1.1.08.001',
  '1.2.01.001',
  '1.2.01.002',
  '1.2.01.003',
  '1.2.01.004',
  '1.2.01.005',
  '1.2.01.006',
  '1.2.01.007',
  '1.2.01.008',
  '1.2.01.009',
  '1.2.01.010',
  '1.2.02.001',
  '1.2.02.002',
  '1.2.02.003',
  '1.2.02.004',
  '2.1.02.001',
  '2.1.03.001',
  '2.1.04.001',
  '2.1.04.002',
  '2.1.06.001',
  '2.2.01.001',
  '2.2.01.002',
  '3.1.001',
  '3.4.001',
  '3.5.001',
  '4.1.01.001',
  '4.1.02.001',
  '4.1.03.001',
  '4.1.04.001',
  '4.1.05.001',
  '4.1.07.001',
  '4.2.01.001',
  '4.2.02.001',
  '5.1.001',
  '5.2.001',
  '5.2.002',
  '5.3.001',
  '5.3.002',
  '5.3.003',
  '5.3.004',
  '5.3.005',
  '5.3.006',
  '5.3.007',
  '5.3.008',
  '5.3.009',
  '5.4.001',
  '5.4.002',
  '5.4.003',
  '5.4.004',
  '5.5.001',
  '5.5.002',
  '5.16.001',
  '5.6.001',
  '5.6.002',
  '5.7.001',
];

function configureEnvForSmokeFull(): void {
  officialUtils.loadProjectEnv();
  // Antes de levantar el módulo: el `.env` del proyecto apunta a producción y
  // esta suite escribe con `SMOKE_DRY_RUN_CRUD_WRITES=false`.
  assertSmokeTargetIsLocal('El smoke FULL');
  process.env.NODE_ENV = process.env.NODE_ENV || 'test';
  process.env.AUTH_REQUIRED = 'true';
  process.env.ENABLE_PUBLIC_SIGNUP = 'false';
  process.env.RATE_LIMIT_MAX = process.env.SMOKE_RATE_LIMIT_MAX || '10000';
  process.env.RATE_LIMIT_WINDOW_MS = process.env.SMOKE_RATE_LIMIT_WINDOW_MS || '900000';
  process.env.SWAGGER_ENABLED = 'false';
  process.env.DB_LOGGING = 'false';
  process.env.SMOKE_DRY_RUN_CRUD_WRITES = 'false';
}

async function configureApp(app: INestApplication): Promise<void> {
  const config = app.get(ConfigService);
  const reflector = app.get(Reflector);
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  app.setGlobalPrefix(config.get<string>('API_PREFIX', 'api'));
  app.use(cookieParser());
  app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(compression({ level: 6, threshold: 1024 }));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new ClassSerializerInterceptor(reflector), new ResponseEnvelopeInterceptor());
}

function expectReached(response: SupertestResponse, label: string): void {
  const message = String(response.body?.message || '').toLowerCase();
  const missingRoute =
    message.startsWith('cannot get') ||
    message.startsWith('cannot post') ||
    message.startsWith('cannot put') ||
    message.startsWith('cannot patch') ||
    message.includes('recurso no encontrado') ||
    message.includes('not found');
  if ([401, 403, 429, 500].includes(response.status) || missingRoute) {
    throw new Error(`${label} devolvió ${response.status}: ${JSON.stringify(response.body)}`);
  }
}

function unwrapRows(body: any): unknown[] {
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.rows)) return body.rows;
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.records)) return body.records;
  if (Array.isArray(body?.data?.rows)) return body.data.rows;
  return [];
}

async function tableExists(dataSource: DataSource, schema: string, tableName: string): Promise<boolean> {
  const rows = (await dataSource.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2
     ) AS exists`,
    [schema, tableName],
  )) as Array<{ exists: boolean }>;
  return Boolean(rows[0]?.exists);
}

/**
 * Borra todo lo que crea este smoke. Cada consulta va marcada por un valor que
 * solo produce el smoke ('SMOKE FULL', 'SMOKE_FULL', códigos 'SMOKE-FULL-*'),
 * nunca por rango de ids ni por fecha, para no rozar datos reales.
 *
 * El filtro de personas usa solo `nombres = 'SMOKE FULL'`. Antes exigía además
 * `email LIKE 'smoke.%@cpa.com'`, y como `persona.email` acepta nulos, cualquier
 * fila que quedara sin correo era invisible para el DELETE y sobrevivía.
 *
 * El orden es hijo → padre: los movimientos y el detalle antes de la
 * transacción, el espacio antes del edificio y el edificio antes de la
 * sucursal. Si se invierte, la FK aborta el borrado y los datos se quedan.
 */
async function cleanupSmokeFullData(dataSource: DataSource): Promise<void> {
  const failures: string[] = [];

  async function run(label: string, sql: string, params: unknown[] = []): Promise<unknown[]> {
    try {
      return (await dataSource.query(sql, params)) as unknown[];
    } catch (error) {
      // Antes cada consulta terminaba en `.catch(() => undefined)`: si una
      // fallaba por FK, las siguientes fallaban en cascada y el smoke pasaba
      // igual, dejando la basura en la base sin una sola línea de aviso.
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  // La transacción contable no se puede localizar una vez borrado el registro
  // de venta-clase, que es quien la referencia. Se anotan los ids primero.
  const ventaRows = (await run(
    'leer venta_clase_registro',
    // Tres caminos: el registro de venta-clase, y las dos FK de `transaccion`
    // que bloquean borrar la clase y la persona. Si una corrida anterior ya
    // borró el registro de venta, sólo los dos últimos encuentran el asiento.
    `SELECT DISTINCT id_transaccion FROM (
       SELECT id_transaccion
         FROM contabilidad.venta_clase_registro
        WHERE situacion_base = 'SMOKE_FULL'
           OR estudiante_texto LIKE 'SMOKE FULL%'
           OR tutor_texto LIKE 'SMOKE FULL%'
       UNION
       SELECT tr.id_transaccion
         FROM contabilidad.transaccion tr
         JOIN servicios_educativos.clase_por_hora c ON c.id_clase = tr.id_clase_por_hora
         JOIN persona.persona p ON p.id_persona = c.id_estudiante
        WHERE p.nombres = 'SMOKE FULL'
       UNION
       SELECT tr.id_transaccion
         FROM contabilidad.transaccion tr
         JOIN persona.persona p ON p.id_persona = tr.id_cliente
        WHERE p.nombres = 'SMOKE FULL'
     ) t
     WHERE id_transaccion IS NOT NULL`,
  )) as Array<{ id_transaccion: number | null }>;
  const transaccionIds = ventaRows.map((row) => row.id_transaccion).filter((id): id is number => id !== null);

  await run(
    'venta_clase_registro',
    `DELETE FROM contabilidad.venta_clase_registro
      WHERE situacion_base = 'SMOKE_FULL'
         OR estudiante_texto LIKE 'SMOKE FULL%'
         OR tutor_texto LIKE 'SMOKE FULL%'`,
  );

  if (transaccionIds.length) {
    await deleteSmokeAsientos(dataSource, transaccionIds).catch((error: unknown) => {
      failures.push(`transaccion: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  const personasSmoke = `SELECT id_persona FROM persona.persona WHERE nombres = 'SMOKE FULL'`;
  const tutoresSmoke = `
    SELECT t.id_tutor
      FROM persona.persona_tutor t
      JOIN persona.persona p ON p.id_persona = t.id_persona
     WHERE p.nombres = 'SMOKE FULL'`;

  await run(
    'cuenta_asignacion',
    `DELETE FROM contabilidad.cuenta_asignacion
      WHERE id_persona_estudiante IN (${personasSmoke}) OR id_persona_tutor IN (${tutoresSmoke})`,
  );

  // Todo lo que referencia a persona_tutor/persona_estudiante y bloquearía su
  // borrado por FK. `clase_curso.id_tutor` no hace falta: su FK es ON DELETE
  // SET NULL, así que no bloquea.
  await run(
    'pago_tutor_detalle',
    `DELETE FROM contabilidad.pago_tutor_detalle
      WHERE id_pago_tutor IN (SELECT id_pago_tutor FROM contabilidad.pago_tutor WHERE id_tutor IN (${tutoresSmoke}))`,
  );
  await run('pago_tutor', `DELETE FROM contabilidad.pago_tutor WHERE id_tutor IN (${tutoresSmoke})`);
  await run(
    'clase_por_hora',
    `DELETE FROM servicios_educativos.clase_por_hora
      WHERE id_estudiante IN (${personasSmoke}) OR id_tutor IN (${tutoresSmoke})`,
  );
  await run(
    'asistencia_clase_curso',
    `DELETE FROM servicios_educativos.asistencia_clase_curso WHERE id_estudiante IN (${personasSmoke})`,
  );
  await run('estudiante_padre', `DELETE FROM persona.estudiante_padre WHERE id_estudiante IN (${personasSmoke})`);

  await run(
    'persona_tutor',
    `DELETE FROM persona.persona_tutor
      WHERE id_persona IN (SELECT id_persona FROM persona.persona WHERE nombres = 'SMOKE FULL')`,
  );
  await run(
    'persona_estudiante',
    `DELETE FROM persona.persona_estudiante
      WHERE id_persona IN (SELECT id_persona FROM persona.persona WHERE nombres = 'SMOKE FULL')`,
  );
  await run('persona', `DELETE FROM persona.persona WHERE nombres = 'SMOKE FULL'`);

  // Infraestructura: nunca se borraba, así que cada corrida dejaba una sucursal,
  // un edificio y un aula nuevos —el código lleva sufijo `Date.now()`, de modo
  // que jamás colisionaban y se iban acumulando corrida tras corrida.
  await run('espacio', `DELETE FROM infraestructura.espacio WHERE nombre = 'Aula Smoke Full'`);
  await run('edificio', `DELETE FROM infraestructura.edificio WHERE codigo LIKE 'SMOKE-FULL-EDI-%'`);
  await run('sucursal', `DELETE FROM infraestructura.sucursal WHERE codigo LIKE 'SMOKE-FULL-SUC-%'`);

  if (failures.length) {
    throw new Error(`La limpieza del smoke FULL dejó datos sin borrar:\n- ${failures.join('\n- ')}`);
  }
}

describe('CPA Plataforma - smoke FULL sistema interno', () => {
  let app: INestApplication;
  let agent: any;
  let dataSource: DataSource;
  let sessionToken: string;
  const smokeRunId = 900000000 + Math.floor(Date.now() % 10000000) * 10;
  const smokeEstudianteId = smokeRunId + 1;
  const smokeTutorPersonaId = smokeRunId + 2;

  beforeAll(async () => {
    configureEnvForSmokeFull();
    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    await configureApp(app);
    await app.init();
    agent = request.agent(app.getHttpServer());
    dataSource = app.get(DataSource);
    // Si una corrida anterior se cayó a mitad —timeout, Ctrl-C, un expect que
    // falla antes de tiempo—, `afterAll` no llega a ejecutarse y su basura
    // queda en la base. Limpiar también al entrar hace que el smoke arranque
    // siempre desde el mismo estado en vez de acumular restos.
    await cleanupSmokeFullData(dataSource);
  }, 90000);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await cleanupSmokeFullData(dataSource);
    }
    if (app) await app.close();
  });

  it('levanta health y bloquea signup público', async () => {
    const health = await agent.get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body?.success).toBe(true);

    const signup = await agent
      .post('/api/auth/publicAuth/signup')
      .send({ id_persona: '123', nombre_usuario: 'smoke.public.signup', password: 'SmokePublicSignup2026!' });
    expect([400, 403]).toContain(signup.status);
    expect(signup.status).not.toBe(201);
  });

  it('hace login por email real @cpa.com y por nombre_usuario', async () => {
    const emailLogin = await agent
      .post('/api/auth/publicAuth/login')
      .send({ email: 'pablo.admin@cpa.com', password: 'PabloAdmin2026!' });
    expectReached(emailLogin, 'login email pablo');
    expect(emailLogin.status).toBe(201);
    expect(emailLogin.body?.data?.sessionToken).toEqual(expect.any(String));
    expect(Array.isArray(emailLogin.body?.data?.permissions)).toBe(true);
    expect(Array.isArray(emailLogin.body?.data?.permisos)).toBe(true);
    expect(emailLogin.body?.data?.permissions.length).toBeGreaterThan(0);
    expect(emailLogin.body?.data?.permissionCodes).toContain('SISTEMA.PERMISOS.VER');
    sessionToken = emailLogin.body.data.sessionToken;

    const usernameLogin = await agent
      .post('/api/auth/publicAuth/login')
      .send({ nombre_usuario: 'pablo.admin', password: 'PabloAdmin2026!' });
    expectReached(usernameLogin, 'login usuario pablo');
    expect(usernameLogin.status).toBe(201);
    expect(usernameLogin.body?.data?.sessionToken).toEqual(expect.any(String));
  });

  it('valida usuarios reales seed, roles y emails sin .test', async () => {
    const rows = (await dataSource.query(
      `SELECT p.email, u.nombre_usuario, u.es_super_usuario
         FROM persona.persona p
         JOIN persona.persona_usuario u ON u.id_persona = p.id_persona
        WHERE u.nombre_usuario IN ('pablo.admin', 'maria.contador', 'katia.admin')
        ORDER BY u.nombre_usuario`,
    )) as Array<{ email: string; nombre_usuario: string; es_super_usuario: boolean }>;
    const usuarios = rows.map((row) => row.nombre_usuario).sort();

    // Cuentas con las que se opera hoy: si falta una, nadie entra al sistema.
    expect(usuarios).toEqual(expect.arrayContaining(['maria.contador', 'pablo.admin']));

    // katia.admin la declara la migración 010 pero fue borrada de la base en algún
    // momento. No se afirma su existencia: recrear una cuenta de administrador que
    // alguien eliminó es una decisión del equipo, no de una prueba. Si vuelve a
    // crearse, esta prueba la valida igual, porque la regla de abajo se aplica a
    // todas las que existan.
    expect(usuarios.length).toBeGreaterThanOrEqual(2);

    // Lo que sí es innegociable para cualquiera que exista: correo institucional
    // y nada que delate una cuenta de pruebas en producción.
    for (const row of rows) {
      expect(row.email).toMatch(/@cpa\.com$/);
      expect(row.email).not.toContain('.test');
    }
  });

  it('valida plan de cuentas oficial activo y sin cuentas sobrantes visibles', async () => {
    const activeGroupRows = (await dataSource.query(
      `SELECT codigo
         FROM contabilidad.grupo_cuenta
        WHERE COALESCE(estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
        ORDER BY codigo`,
    )) as Array<{ codigo: string }>;
    expect(activeGroupRows.map((row) => row.codigo).sort()).toEqual([...EXPECTED_OFFICIAL_GROUP_CODES].sort());

    const activeBaseAccountRows = (await dataSource.query(
      `SELECT codigo
         FROM contabilidad.cuenta
        WHERE COALESCE(estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
          AND codigo NOT LIKE '1.1.02.01.E%'
          AND codigo NOT LIKE '1.1.03.E%'
          AND codigo NOT LIKE '2.1.06.E%'
          AND codigo NOT LIKE '2.1.03.T%'
        ORDER BY codigo`,
    )) as Array<{ codigo: string }>;
    expect(activeBaseAccountRows.map((row) => row.codigo).sort()).toEqual([...EXPECTED_OFFICIAL_ACCOUNT_CODES].sort());

    const requiredRows = (await dataSource.query(
      `SELECT codigo, nombre_cuenta
         FROM contabilidad.cuenta
        WHERE codigo IN ('1.1.01.001', '1.1.01.013', '1.1.02.01.001', '2.1.06.001', '4.1.01.001', '5.1.001')
          AND COALESCE(estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
        ORDER BY codigo`,
    )) as Array<{ codigo: string; nombre_cuenta: string }>;
    expect(requiredRows).toHaveLength(6);
    expect(requiredRows.map((row) => row.nombre_cuenta).join(' | ')).toContain('Ingresos por clases');
  });

  it('valida balance de apertura MAY26 seed balanceado y sin cuentas fiscales activas', async () => {
    const fiscalRows = (await dataSource.query(
      `SELECT codigo
         FROM contabilidad.cuenta
        WHERE COALESCE(estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
          AND (codigo LIKE '1.1.07.%' OR codigo LIKE '2.1.05.%' OR LOWER(nombre_cuenta) LIKE '%iva%' OR LOWER(nombre_cuenta) LIKE '%fiscal%')`,
    )) as Array<{ codigo: string }>;
    expect(fiscalRows).toHaveLength(0);

    const rows = (await dataSource.query(
      `SELECT t.id_transaccion,
              ROUND(COALESCE(SUM(m.debe), 0)::numeric, 2) AS debe,
              ROUND(COALESCE(SUM(m.haber), 0)::numeric, 2) AS haber
         FROM contabilidad.transaccion t
         JOIN contabilidad.transaccion_movimiento_cuenta m ON m.id_transaccion = t.id_transaccion
        WHERE t.sub_tipo_transaccion = 'BALANCE_APERTURA_MAY26'
        GROUP BY t.id_transaccion`,
    )) as Array<{ id_transaccion: number; debe: string; haber: string }>;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].debe)).toBeCloseTo(446695.24, 2);
    expect(Number(rows[0].haber)).toBeCloseTo(446695.24, 2);
  });

  it('valida edición de datos personales y autoprotección del admin', async () => {
    expect(sessionToken).toBeTruthy();

    const updatePersona = await agent
      .patch('/api/personas/persona/900001')
      .set('X-Session-Token', sessionToken)
      .send({ nombres: 'Pablo', apellidos: 'Arauz Caballero' });
    expectReached(updatePersona, 'actualizar persona base pablo');
    expect(updatePersona.status).toBe(200);
    expect(updatePersona.body?.data?.nombres).toBe('Pablo');

    const removeOwnSuper = await agent
      .patch('/api/personas/usuario/900001')
      .set('X-Session-Token', sessionToken)
      .send({ es_super_usuario: false });
    expect(removeOwnSuper.status).toBe(403);
    expect(String(removeOwnSuper.body?.message || '').toLowerCase()).toContain('super usuario');

    const deactivateOwnUser = await agent
      .patch('/api/personas/usuario/900001')
      .set('X-Session-Token', sessionToken)
      .send({ estado_registro: 'Inactivo' });
    expect(deactivateOwnUser.status).toBe(403);
    expect(String(deactivateOwnUser.body?.message || '').toLowerCase()).toContain('desactivar');
  });

  it('valida que contador no puede administrar permisos ni roles', async () => {
    const contadorLogin = await request(app.getHttpServer())
      .post('/api/auth/publicAuth/login')
      .send({ email: 'maria.contador@cpa.com', password: 'MariaContador2026!' });
    expectReached(contadorLogin, 'login contador maria');
    expect(contadorLogin.status).toBe(201);
    const contadorToken = contadorLogin.body?.data?.sessionToken;
    expect(contadorToken).toEqual(expect.any(String));

    const ids = (await dataSource.query(
      `SELECT
         (SELECT id_rol FROM seguridad.rol WHERE codigo = 'CONTADOR' LIMIT 1) AS id_rol,
         (SELECT id_permiso FROM seguridad.permiso WHERE codigo = 'SISTEMA.PERMISOS.GESTIONAR' LIMIT 1) AS id_permiso`,
    )) as Array<{ id_rol: number; id_permiso: number }>;
    expect(ids[0]?.id_rol).toBeTruthy();
    expect(ids[0]?.id_permiso).toBeTruthy();

    const denied = await request(app.getHttpServer())
      .post('/api/seguridad/rol-permiso')
      .set('X-Session-Token', contadorToken)
      .send({ id_rol: ids[0].id_rol, id_permiso: ids[0].id_permiso });
    expect(denied.status).toBe(403);
  });

  it('valida que todos los recursos registrados tienen tabla física y endpoint list', async () => {
    expect(sessionToken).toBeTruthy();
    for (const resource of RESOURCES) {
      await expect(tableExists(dataSource, resource.schema, resource.tableName)).resolves.toBe(true);
      const response = await agent
        .get(`/api/${resource.routeModule}/${resource.routePath}`)
        .set('X-Session-Token', sessionToken)
        .query({ limit: 2, orderDir: 'ASC' });
      expectReached(response, `${resource.key} list`);
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body?.data)).toBe(true);
    }
  }, 120000);

  it('valida batch genérico y compatibilidad frontend batch/validate para todos los recursos', async () => {
    expect(sessionToken).toBeTruthy();
    for (const resource of RESOURCES) {
      const baseUrl = `/api/${resource.routeModule}/${resource.routePath}`;

      const validateResponse = await agent
        .post(`${baseUrl}/batch/validate`)
        .set('X-Session-Token', sessionToken)
        .send({ mode: 'create', items: [{}] });
      expectReached(validateResponse, `${resource.key} batch validate`);
      expect([201, 400]).toContain(validateResponse.status);
      if (validateResponse.status === 201) {
        expect(validateResponse.body?.success).toBe(true);
        expect(validateResponse.body?.data?.totalRows).toBe(1);
      } else {
        expect(validateResponse.body?.success).toBe(false);
      }

      const batchResponse = await agent
        .post(`${baseUrl}/batch`)
        .set('X-Session-Token', sessionToken)
        .send({ items: [] });
      expectReached(batchResponse, `${resource.key} batch endpoint`);
      expect([400, 201]).toContain(batchResponse.status);
    }
  }, 120000);

  it('valida endpoints críticos consumidos por el frontend actual', async () => {
    const criticalRoutes: CriticalRoute[] = [
      { name: 'aulas alias', url: '/api/infraestructura/aula' },
      { name: 'espacios', url: '/api/infraestructura/espacio' },
      { name: 'materia tree', url: '/api/servicios_educativos/materia-tree', minRows: 20 },
      { name: 'unidades educativas', url: '/api/personas/unidad-educativa', minRows: 20 },
      { name: 'productos educativos', url: '/api/servicios_educativos/producto-educativo', minRows: 10 },
      { name: 'config cuentas operativas', url: '/api/contabilidad/configuracion-cuenta-operativa' },
      { name: 'venta clase registro', url: '/api/contabilidad/venta-clase-registro' },
      { name: 'cuentas', url: '/api/contabilidad/cuenta', minRows: 20 },
    ];

    for (const route of criticalRoutes) {
      const response = await agent
        .get(route.url)
        .set('X-Session-Token', sessionToken)
        .query({ limit: 50, orderDir: 'ASC' });
      expectReached(response, route.name);
      expect(response.status).toBe(200);
      const rows = unwrapRows(response.body);
      expect(Array.isArray(rows)).toBe(true);
      if (route.minRows) expect(rows.length).toBeGreaterThanOrEqual(Math.min(route.minRows, 50));
    }
  }, 60000);

  it('valida endpoint único de reportería contable con efectivo, QR y disponible', async () => {
    const response = await agent
      .get('/api/reporteria/contabilidad/powerbi-movimientos')
      .set('X-Session-Token', sessionToken)
      .query({ desde: '2026-01-01', hasta: '2026-12-31', fechaCorte: '2026-12-31' });

    expectReached(response, 'reporteria contable powerbi movimientos');
    expect(response.status).toBe(200);
    expect(response.body?.metadata?.origen || response.body?.data?.metadata?.origen).toBe(
      'contabilidad.v_powerbi_contable_movimiento',
    );
    const metadata = response.body?.metadata || response.body?.data?.metadata;
    const movimientos = response.body?.movimientos || response.body?.data?.movimientos;
    expect(Array.isArray(movimientos)).toBe(true);
    const cuentasEfectivo = metadata?.cuentasEfectivo || metadata?.cuentas_efectivo;
    expect(Array.isArray(cuentasEfectivo)).toBe(true);
    expect(cuentasEfectivo.length).toBeGreaterThanOrEqual(1);
  }, 60000);

  it('valida seeds académicos mínimos y configuración contable operativa', async () => {
    const checks = (await dataSource.query(
      `SELECT
        (SELECT COUNT(*)::int FROM servicios_educativos.materia_tree) AS materia_tree,
        (SELECT COUNT(*)::int FROM persona.unidad_educativa) AS unidad_educativa,
        (SELECT COUNT(*)::int FROM servicios_educativos.producto_educativo) AS producto_educativo,
        (SELECT COUNT(*)::int FROM servicios_educativos.producto_educativo WHERE upper(trim(tipo_producto)) = 'CLASE_POR_HORA') AS producto_clase_por_hora,
        (SELECT COUNT(*)::int FROM contabilidad.configuracion_cuenta_operativa WHERE codigo IN ('CANAL_COBRO_EFECTIVO','CANAL_COBRO_QR','INGRESO_CLASE_POR_HORA')) AS cuentas_operativas`,
    )) as Array<{
      materia_tree: number;
      unidad_educativa: number;
      producto_educativo: number;
      producto_clase_por_hora: number;
      cuentas_operativas: number;
    }>;
    expect(checks[0].materia_tree).toBeGreaterThanOrEqual(180);
    expect(checks[0].unidad_educativa).toBeGreaterThanOrEqual(90);
    // El catálogo bajó de 30+ a ~25 productos a propósito: la migración 019
    // fusionó los productos CLASE_POR_HORA por materia ("Clase por hora - Física",
    // "Clases de Química", ...) en uno solo. La materia se define en materia_tree,
    // no en el producto, así que duplicarlo por materia rompía el catálogo de venta.
    expect(checks[0].producto_educativo).toBeGreaterThanOrEqual(20);
    // Invariante del catálogo: existe exactamente un producto de clase por hora.
    expect(checks[0].producto_clase_por_hora).toBe(1);
    expect(checks[0].cuentas_operativas).toBeGreaterThanOrEqual(3);
  });

  it('valida creación transaccional estudiante/tutor y generación automática de cuentas asociadas', async () => {
    await cleanupSmokeFullData(dataSource);

    const directPersonaCreate = await agent
      .post('/api/personas/persona')
      .set('X-Session-Token', sessionToken)
      .send({ nombres: 'SMOKE FULL', apellidos: 'FRAGMENTADO', email: `smoke.fragmentado.${smokeRunId}@cpa.com` });
    expect(directPersonaCreate.status).toBe(400);
    expect(String(directPersonaCreate.body?.message || '').toLowerCase()).toContain('creación fragmentada');

    const estudiante = await agent
      .post('/api/personas/estudiante/registrar')
      .set('X-Session-Token', sessionToken)
      .send({
        persona: {
          id_persona: smokeEstudianteId,
          nombres: 'SMOKE FULL',
          apellidos: 'ESTUDIANTE',
          telefono: '70000001',
          email: `smoke.estudiante.${smokeRunId}@cpa.com`,
        },
        // codigo_estudiante viaja a propósito para comprobar que el sistema lo ignora.
        estudiante: {
          tipo: 'COLEGIAL',
          nivel_actual: 'SECUNDARIA',
          curso_actual: 'SEXTO',
          turno_actual: 'MAÑANA',
          codigo_estudiante: 'CODIGO-ESCRITO-A-MANO',
        },
      });
    expectReached(estudiante, 'registrar estudiante smoke');
    expect([201, 200]).toContain(estudiante.status);
    expect(estudiante.body?.data?.persona?.id_persona).toBeTruthy();
    expect(estudiante.body?.data?.estudiante?.id_persona).toBeTruthy();

    // El código del estudiante lo genera la base (migración 020), no el cliente.
    const codigoGenerado = String(estudiante.body?.data?.estudiante?.codigo_estudiante || '');
    expect(codigoGenerado).toMatch(/^EST-\d{4}-\d{5}$/);

    // Y es inmutable: un update que intente cambiarlo no lo mueve.
    const intentoCambioCodigo = await agent
      .put(`/api/personas/estudiante/${smokeEstudianteId}`)
      .set('X-Session-Token', sessionToken)
      .send({ codigo_estudiante: 'OTRO-CODIGO', curso_actual: 'QUINTO' });
    expect([200, 201]).toContain(intentoCambioCodigo.status);
    expect(intentoCambioCodigo.body?.data?.codigo_estudiante).toBe(codigoGenerado);
    // El mismo update devuelve los datos de la persona base: la lectura del hijo
    // nunca debe quedarse sin nombre, que es como se identifica al estudiante.
    expect(intentoCambioCodigo.body?.data?.nombres).toBe('SMOKE FULL');
    expect(intentoCambioCodigo.body?.data?.nombre_completo).toBe('SMOKE FULL ESTUDIANTE');

    const tutor = await agent
      .post('/api/personas/tutor/registrar')
      .set('X-Session-Token', sessionToken)
      .send({
        persona: {
          id_persona: smokeTutorPersonaId,
          nombres: 'SMOKE FULL',
          apellidos: 'TUTOR',
          telefono: '70000002',
          email: `smoke.tutor.${smokeRunId}@cpa.com`,
        },
        tutor: {
          pago_por_hora: 45,
          nivel_experiencia: 'SENIOR',
          tipo_estudiante_especialidad: 'COLEGIAL',
          nivel_estudiante_especialidad: 'SECUNDARIA',
        },
      });
    expectReached(tutor, 'registrar tutor smoke');
    expect([201, 200]).toContain(tutor.status);

    const rows = (await dataSource.query(
      `SELECT entidad_tipo, COUNT(*)::int AS count
         FROM contabilidad.cuenta_asignacion
        WHERE (id_persona_estudiante = $1 OR id_persona_tutor = $2)
          AND entidad_tipo IN ('ESTUDIANTE_CXC','ESTUDIANTE_PAQUETE_DIFERIDO','TUTOR_CXP')
        GROUP BY entidad_tipo`,
      [smokeEstudianteId, Number(tutor.body?.data?.tutor?.id_tutor)],
    )) as Array<{ entidad_tipo: string; count: number }>;
    const map = Object.fromEntries(rows.map((row) => [row.entidad_tipo, row.count]));
    expect(map.ESTUDIANTE_CXC).toBeGreaterThanOrEqual(1);
    expect(map.ESTUDIANTE_PAQUETE_DIFERIDO).toBeGreaterThanOrEqual(1);
    expect(map.TUTOR_CXP).toBeGreaterThanOrEqual(1);
  }, 60000);

  it('valida flujo completo venta-clase: clase + venta + detalle + asiento balanceado', async () => {
    const tutorRows = (await dataSource.query(
      `SELECT id_tutor FROM persona.persona_tutor WHERE id_persona = $1 LIMIT 1`,
      [smokeTutorPersonaId],
    )) as Array<{ id_tutor: number }>;
    const materiaRows = (await dataSource.query(
      `SELECT id_tree FROM servicios_educativos.materia_tree ORDER BY id_tree LIMIT 1`,
    )) as Array<{ id_tree: number }>;
    const productoRows = (await dataSource.query(
      `SELECT id_producto_educativo FROM servicios_educativos.producto_educativo ORDER BY id_producto_educativo LIMIT 1`,
    )) as Array<{ id_producto_educativo: number }>;
    const suffix = Date.now();
    const sucursalRows = (await dataSource.query(
      `INSERT INTO infraestructura.sucursal (codigo, nombre, estado_registro)
       VALUES ($1, 'Sucursal Smoke Full', 'Activo')
       RETURNING id_sucursal`,
      [`SMOKE-FULL-SUC-${suffix}`],
    )) as Array<{ id_sucursal: number }>;
    const edificioRows = (await dataSource.query(
      `INSERT INTO infraestructura.edificio (id_sucursal, codigo, nombre, estado_registro)
       VALUES ($1, $2, 'Edificio Smoke Full', 'Activo')
       RETURNING id_edificio`,
      [sucursalRows[0].id_sucursal, `SMOKE-FULL-EDI-${suffix}`],
    )) as Array<{ id_edificio: number }>;
    const aula = await agent.post('/api/infraestructura/aula').set('X-Session-Token', sessionToken).send({
      id_edificio: edificioRows[0].id_edificio,
      tipo_aula: 'TEORIA',
      nombre: 'Aula Smoke Full',
      capacidad: 10,
    });
    expectReached(aula, 'crear aula alias');
    expect([201, 200]).toContain(aula.status);

    const response = await agent
      .post('/api/contabilidad/venta-clase/registrar-batch')
      .set('X-Session-Token', sessionToken)
      .send({
        fecha: '2026-06-25',
        items: [
          {
            hora_ingreso: '08:00',
            hora_salida: '09:00',
            id_estudiante: smokeEstudianteId,
            nombre_estudiante: 'SMOKE FULL ESTUDIANTE',
            id_tutor: Number(tutorRows[0].id_tutor),
            nombre_tutor: 'SMOKE FULL TUTOR',
            id_aula: Number(aula.body?.data?.id_espacio),
            id_materia_tree: Number(materiaRows[0].id_tree),
            id_producto_educativo: Number(productoRows[0].id_producto_educativo),
            materia: 'Matemáticas',
            tema: 'Smoke',
            subtema: 'Smoke',
            motivo_clase: 'NIVELACIÓN',
            efectivo: 50,
            qr: 20,
            cxc: 30,
            paquete: 0,
            precio_unitario: 100,
            cantidad: 1,
            situacion_base: 'SMOKE_FULL',
          },
        ],
      });
    expectReached(response, 'venta clase batch');
    expect(response.status).toBe(201);
    expect(response.body?.success).toBe(true);
    expect(response.body?.data?.count).toBe(1);

    const registro = response.body.data.registros[0];
    expect(registro.transaccion?.tipo_transaccion).toBe('VENTA');
    expect(Number(registro.totales?.debe)).toBeCloseTo(Number(registro.totales?.haber), 2);
    expect(registro.detalle_venta).toBeTruthy();
    expect(registro.transaccion_venta).toBeTruthy();
    expect(Number(registro.transaccion_venta?.monto_impuesto || 0)).toBe(0);
    expect(Number(registro.detalle_venta?.monto_impuesto || 0)).toBe(0);
    expect(registro.venta_clase_registro).toBeTruthy();
    expect(Number(registro.venta_clase_registro?.id_transaccion_venta)).toBe(
      Number(registro.transaccion_venta?.id_transaccion),
    );
  }, 60000);

  it('cierra sesión', async () => {
    const response = await agent.post('/api/auth/privateAuth/logout').set('X-Session-Token', sessionToken).send({});
    expect(response.status).toBeGreaterThanOrEqual(200);
    expect(response.status).toBeLessThan(300);
    expect(response.body?.success).toBe(true);
  });
});
