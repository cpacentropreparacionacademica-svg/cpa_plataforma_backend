import { descuadres } from './cuadre';
import { crearEscuela, crearEstudiante, crearLote, crearProducto, cuentaPorCodigo } from './datos';
import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(240000);

const PARTE = 'contabilidad/venta-clase/registrar-batch';
let e: Entorno;
let escuela: Fila;
let venta: Fila;
let clase: Fila;
let alumno: number;
let bien: number;
let lote: number;

beforeAll(async () => {
  e = await crearEntorno('libro_cerrado');
  escuela = await crearEscuela(e);
  alumno = await crearEstudiante(e);
  bien = await crearProducto(e);
  lote = await crearLote(e, bien, 10, 5);
  venta = await e.ok('post', 'contabilidad/venta-producto/registrar', {
    fecha: '2026-07-10',
    monto_efectivo: 12,
    items: [{ id_bien: bien, cantidad: 1, precio_unitario: 12 }],
  });
  clase = (await registrarClase({ cxc: 5 })).registros[0];
});
afterAll(() => e?.cerrar());
afterEach(async () => expect(await descuadres(e)).toEqual({}));

const fila = (datos: Fila = {}) => ({
  hora_ingreso: '19:00',
  hora_salida: '20:30',
  id_estudiante: alumno,
  id_tutor: escuela.id_tutor,
  id_aula: escuela.id_aula,
  id_materia_tree: escuela.id_materia_tree,
  motivo_clase: 'APOYO',
  ...datos,
});
const registrarClase = (datos: Fila) => e.ok('post', PARTE, { fecha: '2026-07-10', items: [fila(datos)] });
const asiento = (movimientos: Fila[]) =>
  e.llamar('post', 'contabilidad/transaccion/con-movimientos', {
    transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: '2026-07-10' },
    movimientos,
  });

/** Ejecuta SQL como lo haría la propia aplicación y siempre lo deshace. */
async function intentar(consulta: string): Promise<string | null> {
  const sesion = e.db.createQueryRunner();
  await sesion.connect();
  await sesion.startTransaction();
  try {
    await sesion.query(consulta);
    await sesion.query('SET CONSTRAINTS ALL IMMEDIATE');
    return null;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await sesion.rollbackTransaction();
    await sesion.release();
  }
}

describe('Ni con SQL directo', () => {
  it('se agregan líneas a un asiento ya registrado', async () => {
    const id = venta.transaccion.id_transaccion;
    const caja = await cuentaPorCodigo(e, '1.1.01.001');
    const ingreso = await cuentaPorCodigo(e, '4.1.01.001');
    for (const consulta of [
      `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
       VALUES (${id}, ${caja}, 500, 0), (${id}, ${ingreso}, 0, 500)`,
      `INSERT INTO contabilidad.transaccion_detalle_venta (id_transaccion, numero_linea, descripcion, cantidad, precio_unitario)
       VALUES (${id}, 9, 'colada', 1, 100)`,
      `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, id_transaccion)
       VALUES (${bien}, ${lote}, 1, 'VENTA', ${id})`,
    ]) {
      expect(await intentar(consulta)).toMatch(/ya está contabilizado y no admite más líneas/);
    }
  });

  it.each([
    'contabilidad.transaccion CASCADE',
    'contabilidad.transaccion_movimiento_cuenta CASCADE',
    'contabilidad.transaccion_venta CASCADE',
    'contabilidad.transaccion_detalle_venta CASCADE',
    'contabilidad.venta_clase_registro',
    'inventario.movimiento_detalle CASCADE',
  ])('se vacía %s', async (tabla) => {
    // La que se nombra se protege sola: no la salva una tabla que dependa de ella.
    expect(await intentar(`TRUNCATE ${tabla}`)).toContain(
      `La tabla ${tabla.replace(' CASCADE', '')} guarda documentos contabilizados y no se vacía`,
    );
  });

  it('tampoco se vacían los movimientos sin arrastrar a las tablas que dependen de ellos', async () => {
    expect(await intentar('TRUNCATE contabilidad.transaccion_movimiento_cuenta')).not.toBeNull();
  });

  it('se borra el registro del parte de una clase contabilizada', async () => {
    const id = clase.transaccion.id_transaccion;
    expect(await intentar(`DELETE FROM contabilidad.venta_clase_registro WHERE id_transaccion = ${id}`)).toMatch(
      /ya está contabilizado/,
    );
  });
});

describe('Plan de cuentas en uso', () => {
  it.each([
    [{ estado_registro: 'Inactivo' }, /desactivarse/],
    [{ codigo: '1.1.99' }, /código/],
    [{ sub_grupo: 'NO_CORRIENTE' }, /clasificación/],
  ])('un grupo con movimientos no acepta %j', async (cambio, mensaje) => {
    const [grupo] = await e.sql(`SELECT id_grupo_cuenta FROM contabilidad.grupo_cuenta WHERE codigo = '1.1.01'`);
    const respuesta = await e.llamar('put', `contabilidad/grupo-cuenta/${grupo.id_grupo_cuenta}`, cambio);
    expect(respuesta.status).toBe(409);
    expect(respuesta.body.message).toMatch(mensaje);
  });

  it('el grupo superior también está protegido y el nombre sí se corrige', async () => {
    expect(
      await intentar(`UPDATE contabilidad.grupo_cuenta SET estado_registro = 'Inactivo' WHERE codigo = '1.1'`),
    ).toMatch(/desactivarse/);
    expect(
      await intentar(`UPDATE contabilidad.grupo_cuenta SET nombre = 'Disponible' WHERE codigo = '1.1.01'`),
    ).toBeNull();
  });

  it('un grupo sin movimientos se puede desactivar', async () => {
    const [{ id }] = await e.sql(
      `INSERT INTO contabilidad.grupo_cuenta (codigo, nombre, tipo, sub_tipo, sub_grupo)
       VALUES ('1.9.99', 'Sin uso', 'BALANCE', 'ACTIVO', 'CORRIENTE') RETURNING id_grupo_cuenta AS id`,
    );
    expect((await e.llamar('put', `contabilidad/grupo-cuenta/${id}`, { estado_registro: 'Inactivo' })).status).toBe(
      200,
    );
  });

  it.each([
    ['CANAL_COBRO_EFECTIVO', '4.1.01.001', 422],
    ['GASTO_SUELDOS', '1.1.01.001', 422],
    ['INGRESO_CLASE_POR_HORA', '5.2.001', 422],
    ['GASTO_SUELDOS', '5.2.002', 200],
  ])('%s apuntando a %s responde %i', async (codigo, cuenta, estado) => {
    const [cfg] = await e.sql(
      `SELECT id_configuracion_cuenta AS id FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = $1`,
      [codigo],
    );
    const respuesta = await e.llamar('put', `contabilidad/configuracion-cuenta-operativa/${cfg.id}`, {
      id_cuenta: await cuentaPorCodigo(e, cuenta),
    });
    expect(respuesta.status).toBe(estado);
  });
});

describe('Parte de clases', () => {
  it.each([
    ['de menos', 50],
    ['de más', 100],
  ])('pagar %s no se convierte solo en descuento ni en recargo', async (_caso, efectivo) => {
    const respuesta = await e.llamar('post', PARTE, {
      fecha: '2026-07-12',
      items: [fila({ precio_unitario: 80, efectivo })],
    });
    expect(respuesta.status).toBe(400);
    expect(respuesta.body.message).toMatch(/no cuadra/);
  });

  it('sin precio, lo cobrado es el total aunque no se divida exacto', async () => {
    const { registros } = await registrarClase({
      cantidad: 3,
      efectivo: 100,
      hora_ingreso: '10:00',
      hora_salida: '13:00',
    });
    expect(registros[0].monto_total).toBe(100);
  });

  it('un descuento que deja la fila en 0 se rechaza con un mensaje claro', async () => {
    const respuesta = await e.llamar('post', PARTE, {
      fecha: '2026-07-12',
      items: [fila({ precio_unitario: 80, porcentaje_descuento: 100 })],
    });
    expect(respuesta.status).toBe(422);
    expect(respuesta.body.message).toMatch(/queda en 0/);
  });

  it('una clase cobrada no se anula por separado', async () => {
    const ruta = `servicios_educativos/clase-por-hora/${clase.clase_por_hora.id_clase}`;
    const respuesta = await e.llamar('put', ruta, { estado_operativo: 'ANULADA' });
    expect([respuesta.status, respuesta.body.error.code]).toEqual([409, 'CLASE_YA_COBRADA']);
  });

  it('el saldo de paquete no queda negativo por anular su compra ni por un asiento manual', async () => {
    const caja = await cuentaPorCodigo(e, '1.1.01.001');
    const paquete = await cuentaPorCodigo(e, `2.1.06.E${alumno}`);
    const compra = await asiento([
      { id_cuenta: caja, debe: 100, haber: 0 },
      { id_cuenta: paquete, debe: 0, haber: 100 },
    ]);
    const { registros } = await registrarClase({ paquete: 60, hora_ingreso: '08:00', hora_salida: '09:00' });
    const revertir = () =>
      e.llamar('post', `contabilidad/transaccion/${compra.body.data.transaccion.id_transaccion}/revert`, {
        motivo: 'x',
      });
    const usado = await revertir();
    expect([usado.status, usado.body.error.code]).toEqual([422, 'SALDO_PAQUETE_INSUFICIENTE']);
    const manual = await asiento([
      { id_cuenta: paquete, debe: 41, haber: 0 },
      { id_cuenta: caja, debe: 0, haber: 41 },
    ]);
    expect(manual.status).toBe(422);
    await e.ok('post', `contabilidad/venta/${registros[0].transaccion.id_transaccion}/anular`, { motivo: 'x' });
    expect((await revertir()).status).toBe(201);
  });
});

it.each(['1999-01-01', '2062-07-10'])('un documento con fecha %s se rechaza', async (fecha) => {
  const respuesta = await e.llamar('post', 'contabilidad/venta-producto/registrar', {
    fecha,
    monto_efectivo: 12,
    items: [{ id_bien: bien, cantidad: 1, precio_unitario: 12 }],
  });
  expect([respuesta.status, respuesta.body.error.code]).toEqual([400, 'FECHA_INVALIDA']);
});
