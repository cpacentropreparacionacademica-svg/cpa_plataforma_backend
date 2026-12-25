import { descuadres } from './cuadre';
import { crearEscuela, crearLote, crearProducto } from './datos';
import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(240000);

const VENTA = 'contabilidad/venta-producto/registrar';
let e: Entorno;

beforeAll(async () => {
  e = await crearEntorno('existencias');
});
afterAll(() => e?.cerrar());
// Pase lo que pase en cada prueba, libros e inventario deben seguir cuadrando.
afterEach(async () => expect(await descuadres(e)).toEqual({}));

const vender = (idBien: number, cantidad: number) =>
  e.llamar('post', VENTA, {
    fecha: '2026-07-10',
    monto_efectivo: 100000,
    items: [{ id_bien: idBien, cantidad, precio_unitario: 12 }],
  });
const venderOk = async (idBien: number, cantidad: number): Promise<Fila> => {
  const respuesta = await vender(idBien, cantidad);
  expect(respuesta.status).toBe(201);
  return respuesta.body.data;
};
const anular = (venta: Fila) =>
  e.ok('post', `contabilidad/venta/${venta.transaccion.id_transaccion}/anular`, { motivo: 'Error de caja' });
const mover = (datos: Fila) => e.llamar('post', 'inventario/movimiento-detalle', datos);
const saldo = async (idBien: number) => {
  const [fila] = await e.sql(
    `SELECT cantidad_disponible, valor_total FROM inventario.v_stock_bien WHERE id_bien = $1`,
    [idBien],
  );
  return [Number(fila.cantidad_disponible), Number(fila.valor_total)];
};

describe('Agotar un producto deja su valor en cero', () => {
  it.each(['PROM', 'PEPS', 'UEPS'])('%s: un costo con más de dos decimales no deja residuo', async (metodo) => {
    const bien = await crearProducto(e, { metodo_valuacion: metodo });
    await crearLote(e, bien, 3, 0.3333);
    const costos = [await venderOk(bien, 1), await venderOk(bien, 1), await venderOk(bien, 1)].map(
      (v) => v.costo_total,
    );
    expect(costos.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    expect(await saldo(bien)).toEqual([0, 0]);
  });

  it.each([0.335, 0.3345, 1.115])('PEPS a %d: anular fuera de orden y volver a vender', async (costo) => {
    const bien = await crearProducto(e, { metodo_valuacion: 'PEPS' });
    await crearLote(e, bien, 10, costo);
    const primera = await venderOk(bien, 3);
    await venderOk(bien, 2);
    await anular(primera);
    await venderOk(bien, 1);
    await venderOk(bien, 7);
    expect(await saldo(bien)).toEqual([0, 0]);
  });

  it('una salida manual sale al costo promedio, no al del lote', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 10, 10);
    const lote = await crearLote(e, bien, 10, 20, '2026-06-01');
    await venderOk(bien, 10);
    const salida = await mover({ id_bien: bien, id_lote: lote, cantidad: 10, tipo_movimiento: 'SALIDA' });
    expect(salida.status).toBe(201);
    expect(Number(salida.body.data.costo_total)).toBe(150);
    expect(await saldo(bien)).toEqual([0, 0]);
  });
});

describe('Lo ya costeado no se revaloriza', () => {
  it('el método y el tipo de control no cambian con existencias', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 10, 10);
    const conSaldo = await e.llamar('put', `inventario/bien/${bien}`, { metodo_valuacion: 'PEPS' });
    expect([conSaldo.status, conSaldo.body.error.code]).toEqual([409, 'EN_USO']);
    await venderOk(bien, 10);
    expect((await e.llamar('put', `inventario/bien/${bien}`, { metodo_valuacion: 'PEPS' })).status).toBe(200);
  });

  it('cambiar el costo de referencia no toca lo que ya entró', async () => {
    const bien = await crearProducto(e, {
      controla_inventario_loteable: false,
      controla_inventario_no_loteable: true,
      costo_referencia: 5,
    });
    const conLote = await crearProducto(e, { costo_referencia: 5 });
    await e.ok('post', 'inventario/bien-lote', {
      id_bien: conLote,
      lote_codigo: `SIN-COSTO-${conLote}`,
      fecha_compra: '2026-05-02',
      cantidad_compra: 4,
    });
    expect((await mover({ id_bien: bien, cantidad: 4, tipo_movimiento: 'ENTRADA' })).status).toBe(201);
    for (const id of [bien, conLote]) {
      await e.ok('put', `inventario/bien/${id}`, { costo_referencia: 99 });
      expect(await saldo(id)).toEqual([4, 20]);
    }
  });

  it('una compra o entrada anterior a una venta se corrige con un ajuste', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 10, 10);
    // Con promedio, este lote también fijó el costo de la venta aunque no saliera de él.
    const otro = await crearLote(e, bien, 10, 20, '2026-06-01');
    const entrada = await mover({
      id_bien: bien,
      id_lote: otro,
      cantidad: 2,
      costo_unitario: 8,
      tipo_movimiento: 'ENTRADA',
    });
    await venderOk(bien, 5);
    for (const [ruta, cambio] of [
      [`inventario/bien-lote/${otro}`, { costo_compra_unitario: 1 }],
      [`inventario/bien-lote/${otro}`, { cantidad_compra: 300 }],
      [`inventario/bien-lote/${otro}`, { estado_registro: 'Inactivo' }],
      [`inventario/movimiento-detalle/${entrada.body.data.id_movimiento}`, { cantidad: 9 }],
    ] as const) {
      expect((await e.llamar('put', ruta, cambio)).status).toBe(409);
    }
    // Un lote comprado después de esa venta todavía se puede corregir.
    const nuevo = await crearLote(e, bien, 3, 7, '2026-07-01');
    expect((await e.llamar('put', `inventario/bien-lote/${nuevo}`, { cantidad_compra: 4 })).status).toBe(200);
  });
});

it('anular una venta devuelve la mercadería aunque el lote se diera de baja', async () => {
  const bien = await crearProducto(e);
  const lote = await crearLote(e, bien, 5, 5);
  const venta = await venderOk(bien, 5);
  await e.ok('put', `inventario/bien-lote/${lote}`, { estado_registro: 'Inactivo' });
  await anular(venta);
  expect(await saldo(bien)).toEqual([5, 25]);
  expect((await vender(bien, 5)).status).toBe(201);
});

it('dar de baja un lote agotado no cambia el valor de los demás', async () => {
  const bien = await crearProducto(e);
  const agotado = await crearLote(e, bien, 10, 10);
  await crearLote(e, bien, 10, 20, '2026-06-01');
  await venderOk(bien, 10);
  expect(await saldo(bien)).toEqual([10, 150]);
  await e.ok('put', `inventario/bien-lote/${agotado}`, { estado_registro: 'Inactivo' });
  expect(await saldo(bien)).toEqual([10, 150]);
  expect((await venderOk(bien, 10)).costo_total).toBe(150);
});

it('de un espacio a otro, sin tipo, es un traspaso y no cambia el saldo', async () => {
  const { id_aula, id_edificio } = await crearEscuela(e);
  const [otra] = await e.sql(
    `INSERT INTO infraestructura.espacio (id_edificio, tipo, tipo_aula, nombre) VALUES ($1, 'AULA', 'TEORIA', 'Depósito')
     RETURNING id_espacio`,
    [id_edificio],
  );
  const bien = await crearProducto(e);
  const id_lote = await crearLote(e, bien, 5, 5);
  const datos = { id_bien: bien, id_lote, cantidad: 2, id_espacio_salida: id_aula };
  const traspaso = await mover({ ...datos, id_espacio_entrada: otra.id_espacio });
  expect([traspaso.status, traspaso.body.data.tipo_movimiento]).toEqual([201, 'TRASPASO']);
  expect((await mover({ ...datos, id_espacio_entrada: id_aula })).status).toBe(422);
  expect(await saldo(bien)).toEqual([5, 25]);
});

it('una venta que suma 0 no se registra', async () => {
  const bien = await crearProducto(e, { costo_referencia: 0 });
  await crearLote(e, bien, 5, 0);
  const respuesta = await e.llamar('post', VENTA, {
    fecha: '2026-07-10',
    monto_efectivo: 1,
    items: [{ id_bien: bien, cantidad: 1, precio_unitario: 12, porcentaje_descuento: 100 }],
  });
  expect([respuesta.status, respuesta.body.error.code]).toEqual([422, 'REGLA_NO_CUMPLIDA']);
});

it('vender un servicio no abona Existencias', async () => {
  const servicio = await crearProducto(e, {
    tipo: 'SERVICIO',
    controla_inventario_loteable: false,
    costo_referencia: 3,
  });
  const venta = await venderOk(servicio, 2);
  expect(venta.movimientos).toHaveLength(2);
  expect(venta.costo_total).toBe(0);
});

/** Generador con semilla: si falla, falla siempre igual. */
function azar(semilla: number) {
  let estado = semilla;
  return (maximo: number) => {
    estado = (estado * 1103515245 + 12345) % 2147483648;
    return Math.floor((estado / 2147483648) * maximo);
  };
}

it.each(['PROM', 'PEPS', 'UEPS'])('%s: 60 operaciones al azar siempre cuadran', async (metodo) => {
  const siguiente = azar(metodo.length * 7919 + metodo.charCodeAt(0));
  const bien = await crearProducto(e, { metodo_valuacion: metodo });
  const lotes = [await crearLote(e, bien, 7, 3.3333)];
  const ventas: Fila[] = [];
  for (let i = 0; i < 60; i += 1) {
    const cantidad = (1 + siguiente(4000)) / 1000;
    const accion = siguiente(10);
    if (accion < 5) {
      const respuesta = await vender(bien, cantidad);
      expect([201, 409, 422]).toContain(respuesta.status);
      if (respuesta.status === 201) ventas.push(respuesta.body.data);
    } else if (accion < 7 && ventas.length > 0) {
      await anular(ventas.splice(siguiente(ventas.length), 1)[0]);
    } else if (accion < 8) {
      lotes.push(
        await crearLote(e, bien, 1 + siguiente(5), (1 + siguiente(99999)) / 10000, `2026-06-${10 + (i % 18)}`),
      );
    } else {
      const respuesta = await mover({
        id_bien: bien,
        id_lote: lotes[siguiente(lotes.length)],
        cantidad,
        tipo_movimiento: accion === 8 ? 'ENTRADA' : 'SALIDA',
      });
      expect([201, 409]).toContain(respuesta.status);
    }
    const [cantidadFinal, valor] = await saldo(bien);
    expect(valor).toBeGreaterThanOrEqual(0);
    if (cantidadFinal === 0) expect(valor).toBe(0);
  }
  const [queda] = await saldo(bien);
  if (queda > 0) await venderOk(bien, queda);
  expect(await saldo(bien)).toEqual([0, 0]);
});
