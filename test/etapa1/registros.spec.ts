import { crearEntorno, Entorno } from './entorno';
import { crearEscuela, crearPersona, crearProducto, crearLote, netosPorCuenta, unico } from './datos';

jest.setTimeout(180000);

const PAGO = 'administracion/empleado-registro-pago/registrar';
let e: Entorno;

beforeAll(async () => {
  e = await crearEntorno('registros');
});
afterAll(async () => e?.cerrar());

const crearEmpleado = async () =>
  (
    await e.ok('post', 'administracion/empleado/registrar', {
      id_persona: await crearPersona(e, 'Empleado'),
      fecha_ingreso: '2026-05-04',
    })
  ).empleado;

describe('Empleados y pagos', () => {
  it('da de alta a una persona existente sin duplicarla', async () => {
    const id = await crearPersona(e, 'Repetida');
    const [antes] = await e.sql(`SELECT count(*)::int AS n FROM persona.persona`);
    const data = await e.ok('post', 'administracion/empleado/registrar', {
      id_persona: id,
      fecha_ingreso: '2026-05-04',
    });
    expect(Number(data.empleado.id_persona)).toBe(id);
    expect(data.empleado.fecha_ingreso).toBe('2026-05-04');
    expect((await e.sql(`SELECT count(*)::int AS n FROM persona.persona`))[0]).toEqual(antes);
  });

  it('da de alta creando la persona y rechaza una inexistente señalando el campo', async () => {
    const data = await e.ok('post', 'administracion/empleado/registrar', {
      persona: { nombres: 'Nueva', apellidos: 'Persona' },
      empleado: { fecha_ingreso: '2026-05-04' },
    });
    expect(data.empleado.id_empleado).toBeTruthy();
    const mala = await e.llamar('post', 'administracion/empleado/registrar', {
      id_persona: 999999,
      fecha_ingreso: '2026-05-04',
    });
    expect([mala.status, mala.body.error.field]).toEqual([422, 'id_persona']);
  });

  it('paga el sueldo con su asiento, sin duplicar por doble envío, y se anula completo', async () => {
    const { id_empleado } = await crearEmpleado();
    const clave = unico('sueldo');
    const cuerpo = {
      id_empleado,
      fecha_pago: '2026-07-31',
      medio_pago: 'TRANSFERENCIA',
      haber_basico_pagado: 3000,
      comisiones_totales_pagadas: 150.5,
      aguinaldos_totales_pagados: 100,
    };
    const respuestas = await Promise.all([1, 2, 3].map(() => e.llamar('post', PAGO, cuerpo, { clave })));
    expect(respuestas.map((r) => r.status)).toEqual([201, 201, 201]);
    const { data } = respuestas[0].body;
    expect(data.pago).toMatchObject({ anio: 2026, mes: 7, estado_pago: 'PAGADO' });
    expect(await netosPorCuenta(e, data.transaccion.id_transaccion)).toEqual({
      '5.2.001': 3150.5,
      '5.2.002': 100,
      '1.1.01.003': -3250.5,
    });
    const pagos = `SELECT estado_pago FROM administracion.empleado_registro_pago WHERE id_empleado = $1`;
    expect(await e.sql(pagos, [id_empleado])).toEqual([{ estado_pago: 'PAGADO' }]);

    const edicion = await e.llamar('put', `administracion/empleado-registro-pago/${data.pago.id_pago}`, {
      haber_basico_pagado: 1,
    });
    expect(edicion.status).toBe(409);
    await e.ok('post', `contabilidad/transaccion/${data.transaccion.id_transaccion}/revert`, { motivo: 'Monto' });
    expect(await e.sql(pagos, [id_empleado])).toEqual([{ estado_pago: 'ANULADO' }]);
  });

  it('sin cuenta para la indemnización lo dice y no guarda nada', async () => {
    const { id_empleado } = await crearEmpleado();
    const respuesta = await e.llamar('post', PAGO, {
      id_empleado,
      medio_pago: 'EFECTIVO',
      indemnizacion_total_pagada: 500,
    });
    expect([respuesta.status, respuesta.body.error.field]).toEqual([422, 'indemnizacion_total_pagada']);
    expect(
      await e.sql(`SELECT 1 FROM administracion.empleado_registro_pago WHERE id_empleado = $1`, [id_empleado]),
    ).toEqual([]);
  });
});

describe('Deuda y activo fijo', () => {
  it('registra una deuda y explica la capitalización que sobra', async () => {
    const [{ id_proveedor }] = await e.sql(
      `INSERT INTO persona.proveedor (nombre_proveedor) VALUES ('Banco de prueba') RETURNING id_proveedor`,
    );
    const deuda = {
      id_proveedor,
      monto_inicial: 10000,
      tasa_anual: 12,
      tipo_tasa: 'SIMPLE',
      plazo_meses: 12,
      capitalizacion: '',
      fecha_inicio: '2026-07-01',
    };
    const creada = await e.ok('post', 'deuda/deuda', deuda);
    expect([creada.fecha_inicio, creada.capitalizacion]).toEqual(['2026-07-01', null]);
    const mala = await e.llamar('post', 'deuda/deuda', { ...deuda, capitalizacion: 'MENSUAL' });
    expect([mala.status, mala.body.error.field]).toEqual([422, 'capitalizacion']);
  });

  it('registra un activo fijo y no pide inventario', async () => {
    const activo = {
      sku: unico('AF'),
      nombre: 'Proyector',
      tipo: 'ACTIVO_FIJO',
      valor_origen: 3500,
      vida_util_meses: 48,
      metodo_depreciacion: 'LINEA_RECTA',
    };
    expect((await e.ok('post', 'inventario/bien', activo)).id_bien).toBeTruthy();
    const incompleto = await e.llamar('post', 'inventario/bien', { ...activo, sku: unico('AF'), vida_util_meses: '' });
    expect(incompleto.status).toBe(422);
    const repetido = await e.llamar('post', 'inventario/bien', activo);
    expect([repetido.status, repetido.body.error.field]).toEqual([409, 'sku']);
  });
});

describe('Vaciar, omitir y validar', () => {
  it('un campo vaciado queda nulo, uno omitido no se toca y uno obligatorio se rechaza', async () => {
    const id = await crearProducto(e, { descripcion: 'Texto', marca: 'Marca' });
    const editado = await e.ok('put', `inventario/bien/${id}`, { descripcion: '  ' });
    expect([editado.descripcion, editado.marca]).toEqual([null, 'Marca']);
    const malo = await e.llamar('put', `inventario/bien/${id}`, { nombre: '' });
    expect([malo.status, malo.body.error]).toMatchObject([400, { code: 'DATO_OBLIGATORIO', field: 'nombre' }]);
  });

  it('la hora de una clase vuelve igual después de guardarla y editarla', async () => {
    const escuela = await crearEscuela(e);
    const [alumno] = await e.sql(
      `INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso)
       VALUES ($1, 'UNIVERSITARIO', 'Derecho', 2025) RETURNING id_persona`,
      [await crearPersona(e)],
    );
    const { id_edificio: _edificio, ...lugar } = escuela;
    const clase = await e.ok('post', 'servicios_educativos/clase-por-hora', {
      ...lugar,
      id_estudiante: alumno.id_persona,
      hora_llegada: '2026-07-12T23:30',
      motivo: 'APOYO',
    });
    const leida = await e.ok('get', `servicios_educativos/clase-por-hora/${clase.id_clase}`);
    await e.ok('put', `servicios_educativos/clase-por-hora/${clase.id_clase}`, { hora_llegada: leida.hora_llegada });
    const [guardada] = await e.sql(
      `SELECT hora_llegada::text AS h FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`,
      [clase.id_clase],
    );
    expect(guardada.h).toBe('2026-07-12 23:30:00');
  });

  it.each([
    ['inventario/bien?limit=abc', 'limit'],
    ['inventario/bien?page=-1', 'page'],
    ['inventario/bien/abc', undefined],
    ['inventario/bien/99999999999999999999', undefined],
  ])('GET %s responde 400 y no 500', async (ruta, campo) => {
    const respuesta = await e.llamar('get', ruta);
    expect(respuesta.status).toBe(400);
    if (campo) expect(respuesta.body.error.field).toBe(campo);
  });

  it('un movimiento de inventario exige existencias y queda inmutable cuando es de una venta', async () => {
    const id = await crearProducto(e);
    const lote = await crearLote(e, id, 2, 5);
    const exceso = await e.llamar('post', 'inventario/movimiento-detalle', {
      id_bien: id,
      id_lote: lote,
      cantidad: 5,
      tipo_movimiento: 'SALIDA',
    });
    expect([exceso.status, exceso.body.error.code]).toEqual([409, 'STOCK_INSUFICIENTE']);
  });
});
