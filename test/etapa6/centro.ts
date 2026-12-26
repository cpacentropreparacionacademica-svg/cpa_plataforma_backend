import { randomUUID } from 'crypto';
import { crearProducto, netosPorCuenta, unico } from '../etapa1/datos';
import { crearEntorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';

export const HOY = hoyLaPaz();
export const CUENTA = {
  EFECTIVO: '1.1.01.001',
  BANCO: '1.1.01.003',
  EXISTENCIAS: '1.1.08.001',
  PROVEEDORES: '2.1.02.001',
  PRESTAMO: '2.2.01.001',
  AMORTIZACION: '2.2.01.002',
  INTERESES: '5.5.001',
  VARIOS: '5.6.002',
  SOBRANTE: '4.2.02.001',
};

/** El centro con sus usuarios reales y lo que hace falta para comprar, deber y pagar. */
export async function abrirCentro(nombre: string) {
  const e = await crearEntorno(nombre, { permisosReales: true });
  const usuarios: Record<string, number> = {};
  for (const rol of ['ADMINISTRACION', 'CONTADOR', 'DIRECCION', 'CAJERO', 'AUDITOR_LECTURA', 'ADMIN_GENERAL'])
    usuarios[rol] = await crearUsuario(e, [rol]);
  const enviar = (ruta: string, cuerpo: Fila, rol = 'CONTADOR', clave: string = randomUUID()) =>
    e.llamar('post', `registros/${ruta}`, cuerpo, { usuario: usuarios[rol], clave });
  const hecho = async (ruta: string, cuerpo: Fila, rol?: string): Promise<Fila> => {
    const { status, body } = await enviar(ruta, cuerpo, rol);
    if (status !== 201) throw new Error(`${ruta}: ${status} ${JSON.stringify(body)}`);
    return body.data;
  };
  const cuantosAsientos = async () => Number((await e.sql('SELECT count(*) AS n FROM contabilidad.transaccion'))[0].n);
  const [{ id_tienda }] = await e.sql('SELECT id_tienda FROM infraestructura.tienda ORDER BY 1 LIMIT 1');
  const tienda = Number(id_tienda);
  return {
    e,
    usuarios,
    tienda,
    enviar,
    hecho,
    leer: (ruta: string, rol = 'CONTADOR') =>
      e.llamar('get', `registros/${ruta}`, undefined, { usuario: usuarios[rol] }),
    /** `[estado, código, campo]`, y nada quedó escrito en contabilidad. */
    fallo: async (ruta: string, cuerpo: Fila, rol?: string) => {
      const antes = await cuantosAsientos();
      const { status, body } = await enviar(ruta, cuerpo, rol);
      expect(await cuantosAsientos()).toBe(antes);
      return [status, body.error?.code, body.error?.field];
    },
    comprar: (cambios: Fila) =>
      hecho(
        'compra',
        { destino: 'VENTA', cantidad: 10, costo_total: '50', efectivo: '50', es_otra: true, ...cambios },
        'ADMINISTRACION',
      ),
    proveedor: async (): Promise<string> =>
      (await hecho('proveedor', { nombre: unico('Librería') }, 'ADMINISTRACION')).id_proveedor,
    producto: (cambios: Fila = {}) => crearProducto(e, cambios),
    vender: async (id_bien: number, cantidad: number, usuario = usuarios.CAJERO, precio = 12): Promise<number> => {
      const total = cantidad * precio;
      const { transaccion } = await e.ok(
        'post',
        'contabilidad/venta-producto/registrar',
        {
          fecha: HOY,
          id_tienda: tienda,
          monto_efectivo: total,
          monto_qr: 0,
          items: [{ id_bien, cantidad, precio_unitario: precio }],
        },
        { usuario, clave: randomUUID() },
      );
      return Number(transaccion.id_transaccion);
    },
    anular: (tipo: string, id: unknown, rol = 'CONTADOR', clave?: string) =>
      enviar(`documentos/${tipo}/${id}/anular`, { motivo: 'Se registró mal' }, rol, clave),
    cerrarMes: (mes: number) =>
      e.sql(
        `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
         SELECT to_char(d, 'YYYY-MM'), 2026, $1::int, d, (d + interval '1 month - 1 day')::date, 'CERRADO', now(), $2 FROM make_date(2026, $1::int, 1) d
         ON CONFLICT (anio, mes) DO UPDATE SET estado = 'CERRADO', fecha_cierre = now(), id_usuario_cierre = $2`,
        [mes, usuarios.CONTADOR],
      ),
    netos: (id: unknown) => netosPorCuenta(e, Number(id)),
    saldo: async (codigo: string): Promise<number> =>
      Number(
        (
          await e.sql(
            `SELECT COALESCE(sum(m.debe - m.haber), 0) AS neto FROM contabilidad.v_movimiento_contable m WHERE m.codigo_cuenta = $1`,
            [codigo],
          )
        )[0].neto,
      ),
    /** `[unidades, valor]` de un producto. */
    hay: async (id: unknown) => {
      const [fila] = await e.sql(
        'SELECT cantidad_disponible AS n, valor_total AS v FROM inventario.v_stock_bien WHERE id_bien = $1',
        [id],
      );
      return [Number(fila.n), Number(fila.v)];
    },
    cuadre: async (): Promise<Fila> =>
      await e.ok('get', 'registros/inventario-y-mayor', undefined, { usuario: usuarios.CONTADOR }),
  };
}
export type Centro = Awaited<ReturnType<typeof abrirCentro>>;
