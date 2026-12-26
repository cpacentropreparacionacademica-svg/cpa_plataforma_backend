import { crearPersona, cuentaPorCodigo, unico } from '../etapa1/datos';
import { Entorno, Fila } from '../etapa1/entorno';

export const GESTIONES = 'contabilidad/gestiones';
export const ASIENTO = 'contabilidad/transaccion/con-movimientos';
export const REPORTES = 'contabilidad/reportes';

/** Cambia solo el reloj de la API: los temporizadores y la base siguen con el suyo. */
export function fijarHoy(momento: string): void {
  jest.useFakeTimers({
    now: new Date(momento),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}

export interface Personas {
  contador: number;
  direccion: number;
}
export const crearPersonas = async (e: Entorno): Promise<Personas> => ({
  contador: await crearPersona(e, 'Contador'),
  direccion: await crearPersona(e, 'Dirección'),
});

/** `[[código, importe]]`: positivo al debe, negativo al haber. */
export async function lineasDe(e: Entorno, filas: Array<[string, number]>): Promise<Fila[]> {
  const lineas = [];
  for (const [codigo, importe] of filas) {
    const id_cuenta = String(await cuentaPorCodigo(e, codigo));
    lineas.push(importe > 0 ? { id_cuenta, debe: importe.toFixed(2) } : { id_cuenta, haber: (-importe).toFixed(2) });
  }
  return lineas;
}

export async function asentar(e: Entorno, fecha: string, filas: Array<[string, number]>, glosa = 'Prueba') {
  const movimientos = (await lineasDe(e, filas)).map((linea) => ({ debe: 0, haber: 0, ...linea }));
  const transaccion = { tipo_transaccion: 'GENERAL', fecha_transaccion: fecha, glosa };
  const data = await e.ok('post', ASIENTO, { transaccion, movimientos });
  return Number(data.transaccion.id_transaccion);
}

export async function cerrarMeses(e: Entorno, gestion: Fila, usuario: number, cuantos = 11): Promise<void> {
  const actual = await e.ok('get', `${GESTIONES}/${gestion.id}`);
  for (const mes of actual.meses.slice(0, cuantos)) {
    if (mes.estado !== 'CERRADO')
      await e.ok('post', `${REPORTES}/periodos/${mes.id}/cerrar`, {}, { usuario, clave: unico('mes') });
  }
}

export async function confirmarControl(e: Entorno, gestion: Fila, usuario: number): Promise<void> {
  const { puntos } = await e.ok('get', `${GESTIONES}/${gestion.id}/control`);
  for (const punto of puntos.filter((p: Fila) => p.tipo === 'MANUAL' && p.estado !== 'OK')) {
    await e.ok('post', `${GESTIONES}/${gestion.id}/control/${punto.codigo}`, { hecho: true }, { usuario });
  }
}

/** Lo que enviaría la pantalla después de mostrar la vista previa y aceptar las advertencias. */
export async function solicitudDeCierre(e: Entorno, gestion: Fila): Promise<{ huella: string; aceptadas: Fila[] }> {
  const previa = await e.ok('get', `${GESTIONES}/${gestion.id}/previa`);
  const aceptadas = previa.control.puntos
    .filter((p: Fila) => p.nivel === 'ADVIERTE' && p.estado === 'PENDIENTE')
    .map((p: Fila) => ({ codigo: p.codigo, motivo: 'Revisado en la prueba' }));
  return { huella: previa.huella, aceptadas };
}

export async function cerrar(e: Entorno, gestion: Fila, usuario: number): Promise<Fila> {
  const cuerpo = await solicitudDeCierre(e, gestion);
  return e.ok('post', `${GESTIONES}/${gestion.id}/cerrar`, cuerpo, { usuario, clave: unico('cerrar') });
}

/** Todo lo que alguien imprime de un rango. */
export async function reportes(e: Entorno, desde: string, hasta: string): Promise<Record<string, Fila>> {
  const rango = `desde=${desde}&hasta=${hasta}&pageSize=200`;
  const caja = await cuentaPorCodigo(e, '1.1.01.001');
  const ingreso = await cuentaPorCodigo(e, '4.1.05.001');
  return {
    diario: await e.ok('get', `${REPORTES}/libro-diario?${rango}&incluirCierre=false`),
    caja: await e.ok('get', `${REPORTES}/libro-mayor?${rango}&idCuenta=${caja}`),
    ingreso: await e.ok('get', `${REPORTES}/libro-mayor?${rango}&idCuenta=${ingreso}`),
    comprobacion: await e.ok('get', `${REPORTES}/balance-comprobacion?${rango}`),
    resultados: await e.ok('get', `${REPORTES}/estado-resultados?${rango}`),
    balance: await e.ok('get', `${REPORTES}/balance-general?fechaCorte=${hasta}`),
  };
}

/** Número de filas de todo lo que un cierre escribe. */
export async function recuento(e: Entorno): Promise<Fila> {
  const [fila] = await e.sql(`SELECT
    (SELECT count(*)::int FROM contabilidad.transaccion) AS asientos,
    (SELECT count(*)::int FROM contabilidad.transaccion_movimiento_cuenta) AS movimientos,
    (SELECT count(*)::int FROM contabilidad.cierre_gestion) AS cierres,
    (SELECT count(*)::int FROM contabilidad.gestion_contable) AS gestiones,
    (SELECT count(*)::int FROM contabilidad.periodo_contable WHERE estado = 'CERRADO') AS cerrados`);
  return fila;
}
