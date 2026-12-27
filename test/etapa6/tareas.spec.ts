import { randomUUID } from 'crypto';
import { crearEscuela, crearEstudiante, crearProducto, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';

jest.setTimeout(240000);

let e: Entorno;
const usuarios: Record<string, number> = {};
let escuela: Awaited<ReturnType<typeof crearEscuela>>;

beforeAll(async () => {
  e = await crearEntorno('registros_tareas', { permisosReales: true });
  for (const rol of ['ADMINISTRACION', 'COORDINADOR_ACADEMICO', 'CONTADOR', 'CAJERO', 'DIRECCION']) {
    usuarios[rol] = await crearUsuario(e, [rol]);
  }
  escuela = await crearEscuela(e);
});
afterAll(() => e?.cerrar());

const enviar = (tarea: string, cuerpo: Fila, rol = 'ADMINISTRACION', clave: string = randomUUID()) =>
  e.llamar('post', `registros/${tarea}`, cuerpo, { usuario: usuarios[rol], clave });
const hecho = async (tarea: string, cuerpo: Fila, rol?: string) => {
  const { status, body } = await enviar(tarea, cuerpo, rol);
  if (status !== 201) throw new Error(`${tarea}: ${status} ${JSON.stringify(body)}`);
  return body.data;
};
const foto = async () =>
  Promise.all(
    [
      'servicios_educativos.producto_educativo',
      'servicios_educativos.curso_version',
      'servicios_educativos.horarios',
      'servicios_educativos.clase_curso',
      'inventario.bien',
      'inventario.bien_lote',
      'persona.proveedor',
      'infraestructura.sucursal',
      'infraestructura.edificio',
      'infraestructura.espacio',
    ].map(async (tabla) => (await e.sql(`SELECT count(*)::int AS n FROM ${tabla}`))[0].n),
  );
const fallo = async (tarea: string, cuerpo: Fila, rol?: string) => {
  const antes = await foto();
  const { status, body } = await enviar(tarea, cuerpo, rol);
  expect(await foto()).toEqual(antes);
  return [status, body.error?.code, body.error?.field];
};

const anio = new Date().getUTCFullYear() + 1;
const curso = (cambios: Fila = {}): Fila => ({
  curso: { nombre: unico('Curso'), cupo: 1 },
  precio: '350',
  fecha_inicio: `${anio}-03-01`,
  fecha_fin: `${anio}-03-31`,
  horario: [
    { dia: 'martes', desde: '08:00', hasta: '10:00' },
    { dia: 'jueves', desde: '08:00', hasta: '10:00' },
  ],
  ...cambios,
});

describe('Curso con horario', () => {
  it('coordinación crea curso, grupo, horario y todas las clases', async () => {
    const data = await hecho('curso', curso(), 'COORDINADOR_ACADEMICO');
    const [{ n, dias }] = await e.sql(
      `SELECT count(*)::int AS n, array_agg(DISTINCT extract(isodow FROM fecha)::int) AS dias
         FROM servicios_educativos.clase_curso WHERE id_curso_version = $1`,
      [data.id_curso_version],
    );
    expect([data.clases, dias, data.grupo]).toEqual([n, [2, 4], `Marzo ${anio}`]);
    expect(n).toBeGreaterThan(7);
  });

  it('otro grupo del mismo curso no pide ni repite nombre', async () => {
    const primero = await hecho('curso', curso());
    const [{ id }] = await e.sql(
      `SELECT id_producto_educativo AS id FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [primero.id_curso_version],
    );
    const deTarde = [{ dia: 'martes', desde: '15:00', hasta: '17:00' }];
    const segundo = await hecho('curso', curso({ curso: undefined, id_producto_educativo: id, horario: deTarde }));
    expect(segundo.grupo).toBe(`Marzo ${anio} · grupo 2`);
    // Las listas muestran solo este nombre: lleva el curso delante para no confundirse con otro del mismo mes.
    const nombres = await e.sql(
      `SELECT nombre_version FROM servicios_educativos.curso_version WHERE id_producto_educativo = $1 ORDER BY 1`,
      [id],
    );
    expect(nombres.map((fila) => fila.nombre_version)).toEqual([
      `${primero.curso} · Marzo ${anio}`,
      `${primero.curso} · Marzo ${anio} · grupo 2`,
    ]);
    expect(
      await fallo('curso', curso({ curso: undefined, id_producto_educativo: id, grupo: `marzo ${anio}` })),
    ).toEqual([409, 'YA_EXISTE', 'grupo']);
  });

  it('tutor o aula ocupados: no guarda nada, ni con dos envíos a la vez', async () => {
    const con = { id_tutor: escuela.id_tutor, id_aula: escuela.id_aula };
    const envios = await Promise.all([enviar('curso', curso(con)), enviar('curso', curso(con))]);
    expect(envios.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await fallo('curso', curso({ id_tutor: con.id_tutor }))).toEqual([409, 'HORARIO_OCUPADO', 'id_tutor']);
    expect(await fallo('curso', curso({ id_aula: con.id_aula }))).toEqual([409, 'HORARIO_OCUPADO', 'id_aula']);
    const despues = [{ dia: 'martes', desde: '10:00', hasta: '11:00' }];
    await hecho('curso', curso({ ...con, horario: despues }));
  });

  it('explica en su campo lo que no puede ser', async () => {
    const feriado = [{ dia: 'feriado', desde: '08:00', hasta: '09:00' }];
    expect((await fallo('curso', curso({ horario: feriado })))[2]).toBe('horario.0.dia');
    const alReves = [{ dia: 'lunes', desde: '10:00', hasta: '09:00' }];
    expect((await fallo('curso', curso({ horario: alReves })))[2]).toBe('horario.0.hasta');
    expect((await fallo('curso', curso({ fecha_fin: `${anio}-02-01` })))[2]).toBe('fecha_fin');
    expect((await fallo('curso', curso({ id_tutor: '999999' })))[0]).toBe(422);
    expect((await fallo('curso', curso(), 'CAJERO'))[0]).toBe(403);
  });
});

describe('Matrícula', () => {
  const cobro = { efectivo: '350' };

  it('el último lugar es de uno solo, y quien se retiró puede volver', async () => {
    const { id_curso_version } = await hecho('curso', curso());
    const [ana, beto] = [await crearEstudiante(e), await crearEstudiante(e)];
    const envios = await Promise.all(
      [ana, beto].map((id_estudiante) => enviar('matricula', { id_curso_version, id_estudiante, cobro })),
    );
    expect(envios.map(({ status }) => status).sort()).toEqual([201, 409]);
    const dentro = envios[0].status === 201 ? ana : beto;
    const otro = dentro === ana ? beto : ana;
    const repetida = await enviar('matricula', { id_curso_version, id_estudiante: dentro, cobro });
    expect(repetida.body.error.code).toBe('YA_EXISTE');
    expect((await enviar('matricula', { id_curso_version, id_estudiante: otro, cobro })).body.error.code).toBe(
      'SIN_CUPO',
    );
    const { body } = await e.llamar('get', 'registros/cursos', undefined, { usuario: usuarios.COORDINADOR_ACADEMICO });
    expect(body.data.find((c: Fila) => c.id_curso_version === id_curso_version)).toMatchObject({
      precio: '350.00',
      cupo: 1,
      inscritos: 1,
    });
    await e.sql(
      `UPDATE servicios_educativos.inscripcion_curso SET estado = 'RETIRADA', fecha_baja = CURRENT_DATE
        WHERE id_curso_version = $1`,
      [id_curso_version],
    );
    const vuelve = await hecho(
      'matricula',
      { id_curso_version, id_estudiante: dentro, reincorporar: true },
      'COORDINADOR_ACADEMICO',
    );
    expect(vuelve.lugares_libres).toBe(0);
  });

  it('un curso terminado no admite matrículas', async () => {
    const { id_curso_version } = await hecho('curso', curso({ fecha_inicio: '2025-03-01', fecha_fin: '2025-03-31' }));
    const { body } = await enviar('matricula', { id_curso_version, id_estudiante: await crearEstudiante(e), cobro });
    expect(body.error.code).toBe('CURSO_TERMINADO');
  });
});

const compra = (cambios: Fila = {}): Fila => ({
  destino: 'VENTA',
  producto: { nombre: unico('Cuaderno'), precio: '12' },
  cantidad: 3,
  costo_total: '10',
  efectivo: '10',
  ...cambios,
});

describe('Compras y existencias', () => {
  it('producto y proveedor nuevos en una sola tarea, con códigos automáticos', async () => {
    const proveedor = { nombre: unico('Librería'), telefono: '33000000' };
    const data = await hecho('compra', compra({ proveedor }));
    expect(data).toMatchObject({ existencias: '3', codigo: expect.stringMatching(/^P-\d{5,}$/) });
    const [lote] = await e.sql(
      `SELECT l.costo_compra_unitario AS costo, p.nombre_proveedor AS proveedor, b.es_producto_tienda AS tienda
         FROM inventario.bien_lote l JOIN inventario.bien b USING (id_bien)
         JOIN persona.proveedor p ON p.id_proveedor = l.id_proveedor_compra WHERE l.id_bien = $1`,
      [data.id_bien],
    );
    expect([Number(lote.costo), lote.proveedor, lote.tienda]).toEqual([3.3333, proveedor.nombre, true]);
    const otra = compra({ producto: undefined, id_bien: data.id_bien, cantidad: 2 });
    expect((await hecho('compra', otra)).existencias).toBe('5');
    const { body } = await e.llamar('get', 'registros/existencias', undefined, { usuario: usuarios.ADMINISTRACION });
    expect(body.data).toContainEqual(expect.objectContaining({ id_bien: data.id_bien, existencias: '5' }));
  });

  it('un error al final no deja ni proveedor ni producto', async () => {
    const proveedor = { nombre: unico('Librería') };
    const sinPrecio = { nombre: unico('Lápiz') };
    expect(await fallo('compra', compra({ proveedor, producto: sinPrecio }))).toEqual([
      400,
      'DATO_OBLIGATORIO',
      'producto.precio',
    ]);
    const repetido = compra();
    await hecho('compra', repetido);
    expect(await fallo('compra', repetido)).toEqual([409, 'YA_EXISTE', 'producto.nombre']);
  });

  it('doble envío: la compra entra una vez', async () => {
    const id_bien = await crearProducto(e);
    const clave = randomUUID();
    const datos = compra({ producto: undefined, id_bien });
    await Promise.all([1, 2, 3].map(() => enviar('compra', datos, 'ADMINISTRACION', clave)));
    expect((await enviar('compra', datos, 'ADMINISTRACION', clave)).body.data.existencias).toBe('3');
  });

  it('un producto que no usa lotes también recibe compras', async () => {
    const id_bien = await crearProducto(e, {
      controla_inventario_loteable: false,
      controla_inventario_no_loteable: true,
    });
    expect((await hecho('compra', compra({ producto: undefined, id_bien }))).existencias).toBe('3');
    expect((await hecho('ajuste-existencias', { id_bien, contadas: 1, motivo: 'Conteo' })).ahora).toBe(1);
  });

  it('contar corrige hacia abajo entre varios lotes y hacia arriba, sin pisar cambios ajenos', async () => {
    const id_bien = await crearProducto(e);
    const datos = compra({ producto: undefined, id_bien });
    await hecho('compra', datos);
    await hecho('compra', { ...datos, es_otra: true });
    expect(
      await hecho('ajuste-existencias', { id_bien, contadas: 1, motivo: 'Conteo', segun_sistema: 6 }),
    ).toMatchObject({
      antes: 6,
      ahora: 1,
    });
    expect((await hecho('ajuste-existencias', { id_bien, contadas: 4, motivo: 'Conteo' })).ahora).toBe(4);
    const viejo = await enviar('ajuste-existencias', { id_bien, contadas: 9, motivo: 'Conteo', segun_sistema: 6 });
    expect(viejo.body.error.code).toBe('EXISTENCIAS_CAMBIARON');
    const aLaVez = await Promise.all(
      [2, 3].map((contadas) => enviar('ajuste-existencias', { id_bien, contadas, motivo: 'Conteo', segun_sistema: 4 })),
    );
    expect(aLaVez.map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  it('un proveedor repetido se avisa, también escrito distinto', async () => {
    const nombre = unico('Papelería Ñandú');
    await hecho('proveedor', { nombre });
    const igual = nombre.toUpperCase().replace('Ñ', 'N').replace('Í', 'I');
    expect(await fallo('proveedor', { nombre: `  ${igual} ` })).toEqual([409, 'YA_EXISTE', 'nombre']);
  });
});

describe('Deudas del centro', () => {
  const nueva = async () => {
    const { id_proveedor } = await hecho('proveedor', { nombre: unico('Banco') });
    return hecho(
      'deuda',
      { id_proveedor, motivo: 'PRESTAMO', medio: 'BANCO', monto: '1000', tasa_anual: '12', plazo_meses: 10 },
      'CONTADOR',
    );
  };
  const enLista = async (id: string) => {
    const { body } = await e.llamar('get', 'registros/deudas', undefined, { usuario: usuarios.DIRECCION });
    return body.data.find((deuda: Fila) => deuda.id_deuda === id);
  };

  it('contabilidad registra la deuda y la cuota propuesta; dirección la ve', async () => {
    const { id_deuda } = await nueva();
    const { proxima_cuota } = await enLista(id_deuda);
    expect(proxima_cuota).toEqual({ capital: 95.58, interes: 10, seguro: 0, total: 105.58 });
    const pago = await hecho(
      `deuda/${id_deuda}/cuota`,
      { capital: '95.58', interes: '10', medio: 'BANCO' },
      'CONTADOR',
    );
    expect(pago).toMatchObject({ total: 105.58, saldo: 904.42 });
    expect(await enLista(id_deuda)).toMatchObject({ saldo: 904.42, cuotas_pagadas: 1 });
  });

  it('nunca se paga más de lo que se debe, ni con dos cuotas a la vez ni con doble envío', async () => {
    const { id_deuda } = await nueva();
    const pagar = (capital: string, clave?: string) =>
      enviar(`deuda/${id_deuda}/cuota`, { capital, medio: 'BANCO' }, 'CONTADOR', clave);
    const dos = await Promise.all([pagar('600'), pagar('600')]);
    expect(dos.map(({ status }) => status).sort()).toEqual([201, 409]);
    const clave = randomUUID();
    await Promise.all([pagar('100', clave), pagar('100', clave)]);
    expect((await enLista(id_deuda)).saldo).toBe(300);
    expect((await pagar('0')).body.error.code).toBe('DATO_OBLIGATORIO');
  });

  it('administración ve las deudas, pero no las registra', async () => {
    expect((await fallo('deuda', { motivo: 'PRESTAMO', monto: '1' }))[0]).toBe(403);
    expect((await fallo('deuda/1/cuota', { capital: '1' }))[0]).toBe(403);
  });
});

describe('Aula', () => {
  it('con edificio y sucursal nuevos, sin escribir códigos; repetida se avisa', async () => {
    const edificio = { nombre: unico('Edificio'), sucursal: unico('Sucursal') };
    const nombre = unico('Aula');
    const data = await hecho('aula', { nombre, capacidad: 20, edificio });
    const [{ id_edificio }] = await e.sql(`SELECT id_edificio FROM infraestructura.espacio WHERE id_espacio = $1`, [
      data.id_espacio,
    ]);
    expect(await fallo('aula', { nombre: nombre.toLowerCase(), id_edificio })).toEqual([409, 'YA_EXISTE', 'nombre']);
    expect(await fallo('aula', { nombre, edificio: { ...edificio, nombre: 'Otro' } })).toEqual([
      409,
      'YA_EXISTE',
      'edificio.sucursal',
    ]);
    expect(await fallo('aula', { nombre, edificio: { nombre: 'Suelto' } })).toEqual([
      400,
      'DATO_OBLIGATORIO',
      'edificio.id_sucursal',
    ]);
  });
});
