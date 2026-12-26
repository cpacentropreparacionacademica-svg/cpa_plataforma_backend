import { crearProducto, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { cerrar, cerrarMeses, confirmarControl, crearPersonas, fijarHoy, GESTIONES } from '../etapa5/comun';

jest.setTimeout(300000);

let e: Entorno;
let contador: number;
let gestion: Fila;
let proveedor: string;
let bien: number;

const enviar = (ruta: string, cuerpo: Fila) =>
  e.llamar('post', `registros/${ruta}`, cuerpo, { usuario: contador, clave: unico('envio') });
const comprar = (fecha_compra: string) =>
  enviar('compra', {
    ...{ destino: 'VENTA', id_bien: bien, cantidad: 3, costo_total: '100', por_pagar: '100' },
    ...{ id_proveedor: proveedor, fecha_compra, es_otra: true },
  });
const cuadre = async (): Promise<Fila[]> =>
  (await e.llamar('get', 'registros/inventario-y-mayor', undefined, { usuario: contador })).body.data.cuentas;

beforeAll(async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('compras_gestion');
  contador = (await crearPersonas(e)).contador;
  const fechas = { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' };
  gestion = await e.ok('post', GESTIONES, fechas, { usuario: contador });
  bien = await crearProducto(e);
  proveedor = (await enviar('proveedor', { nombre: 'Papelera' })).body.data.id_proveedor;
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

it('cerrar el año conserva existencias y deudas; con fecha del año cerrado no se compra ni se anula', async () => {
  const comprada = await comprar('2026-11-20');
  expect(comprada.status).toBe(201);
  await cerrarMeses(e, gestion, contador);
  await confirmarControl(e, gestion, contador);
  await cerrar(e, gestion, contador);

  expect(await cuadre()).toEqual([expect.objectContaining({ inventario: 100, mayor: 100, diferencia: 0 })]);
  const tarde = await comprar('2026-12-20');
  expect([tarde.status, tarde.body.error.code]).toEqual([409, 'PERIODO_CERRADO']);
  const anular = `documentos/COMPRA/${comprada.body.data.id_compra}/anular`;
  expect((await enviar(anular, { motivo: 'Se registró mal', fecha: '2026-12-20' })).status).toBe(409);

  // Lo del año anterior se paga en el nuevo.
  const pago = await enviar(`proveedor/${proveedor}/pago`, { importe: '100', medio: 'EFECTIVO' });
  expect(pago.status).toBe(201);
  expect(await cuadre()).toEqual([expect.objectContaining({ diferencia: 0, sin_explicar: 0 })]);
});
