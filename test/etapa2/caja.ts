import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { crearLote, crearProducto } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

export const HOY = hoyLaPaz();
type Respuesta = { status: number; body: Fila };

/** `[estado, código, campo]` de una respuesta con error. */
export const error = ({ status, body }: Respuesta) => [status, body.error?.code, body.error?.field];

/** Una tienda con producto de sobra, su contador, y lo que se puede hacer en sus cajas. */
export async function abrirTienda(nombre: string) {
  const e: Entorno = await crearEntorno(nombre, { permisosReales: true });
  const contador = await crearUsuario(e, ['CONTADOR']);
  const direccion = await crearUsuario(e, ['DIRECCION']);
  const bien = await crearProducto(e);
  await crearLote(e, bien, 5000, 5);
  const [{ id_tienda }] = await e.sql('SELECT id_tienda FROM infraestructura.tienda ORDER BY 1 LIMIT 1');
  const tienda = Number(id_tienda);

  const pedirVenta = (usuario: number, efectivo: number, qr = 0, extra: Fila = {}) =>
    e.llamar(
      'post',
      'contabilidad/venta-producto/registrar',
      {
        fecha: HOY,
        id_tienda: tienda,
        monto_efectivo: efectivo,
        monto_qr: qr,
        items: [{ id_bien: bien, cantidad: 1, precio_unitario: efectivo + qr }],
        ...extra,
      },
      { usuario },
    );
  return {
    e,
    contador,
    direccion,
    tienda,
    cajero: () => crearUsuario(e, ['CAJERO']),
    pedirVenta,
    vender: async (...datos: Parameters<typeof pedirVenta>): Promise<number> => {
      const { status, body } = await pedirVenta(...datos);
      if (status >= 300) throw new Error(JSON.stringify(body));
      return Number(body.data.transaccion.id_transaccion);
    },
    anular: (id: number, cuerpo: Fila = {}) =>
      e.llamar(
        'post',
        `contabilidad/venta/${id}/anular`,
        { motivo: 'El cliente devolvió el producto', ...cuerpo },
        { usuario: contador },
      ),
    cerrar: (usuario: number, efectivo_contado: number, extra: Fila = {}, clave?: string) =>
      e.llamar('post', 'caja/cierres', { efectivo_contado, ...extra }, { usuario, clave }),
    dia: async (usuario: number) =>
      (await e.ok('get', `caja/cierres/dia?fecha=${HOY}`, undefined, { usuario })).cajas as Fila[],
    sinCerrar: async (filtros = '', usuario = contador) =>
      e.llamar('get', `cierres-caja/sin-cerrar?limit=100${filtros}`, undefined, { usuario }),
    revisar: (id: number | string, usuario = contador, cuerpo: Fila = {}) =>
      e.llamar('post', `cierres-caja/${id}/revisar`, cuerpo, { usuario }),
    reabrir: (id: number | string, usuario = direccion, motivo = 'Contó mal el efectivo') =>
      e.llamar('post', `cierres-caja/${id}/reabrir`, { motivo }, { usuario }),
  };
}
export type Tienda = Awaited<ReturnType<typeof abrirTienda>>;
