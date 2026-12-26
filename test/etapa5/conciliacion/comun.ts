import request from 'supertest';
import { crearPersona, cuentaPorCodigo, unico } from '../../etapa1/datos';
import { Entorno, Fila } from '../../etapa1/entorno';
import { ASIENTO } from '../comun';

export const CONC = 'contabilidad/conciliacion';
export const [CAJA, BANCO, QR] = ['1.1.01.001', '1.1.01.003', '1.1.01.013'];

/** Una fila del extracto inventado: fecha, referencia, detalle, importe con signo y, si hay, saldo. */
export type FilaBanco = [fecha: string, referencia: string, detalle: string, importe: number, saldo?: number];

/** CSV con saldo corrido a partir de `inicial`. Con `null`, sin columna de saldo. */
export function csv(filas: FilaBanco[], inicial: number | null = 0): Buffer {
  let saldo = inicial ?? 0;
  const lineas = filas.map(([fecha, referencia, detalle, importe, escrito]) => {
    saldo = Math.round((saldo + importe) * 100) / 100;
    const celdas = [fecha.split('-').reverse().join('/'), referencia, detalle, importe.toFixed(2)];
    return [...celdas, ...(inicial === null ? [] : [(escrito ?? saldo).toFixed(2)])].join(';');
  });
  return Buffer.from([`Fecha;Referencia;Detalle;Importe${inicial === null ? '' : ';Saldo'}`, ...lineas].join('\n'));
}

export interface Envio {
  usuario: number;
  clave?: string;
  nombre?: string;
}

export function enviar(e: Entorno, ruta: string, archivo: Buffer, datos: Fila, { usuario, clave, nombre }: Envio) {
  const llamada = request(e.app.getHttpServer())
    .post(`/api/${CONC}/${ruta}`)
    .set('X-Session-Token', String(usuario))
    .field('datos', JSON.stringify(datos))
    .attach('archivo', archivo, nombre ?? 'extracto.csv');
  return clave ? llamada.set('Idempotency-Key', clave) : llamada;
}

export async function previa(
  e: Entorno,
  cuenta: string,
  archivo: Buffer,
  usuario: number,
  datos: Fila = {},
): Promise<Fila> {
  const { status, body } = await enviar(e, `cuentas/${cuenta}/extractos/previa`, archivo, datos, { usuario });
  if (status !== 200) throw new Error(`La vista previa respondió ${status}: ${JSON.stringify(body)}`);
  return body.data;
}

/** Vista previa y guardado, como lo hace la pantalla. */
export async function subir(
  e: Entorno,
  cuenta: string,
  archivo: Buffer,
  usuario: number,
  datos: Fila = {},
): Promise<Fila> {
  const { huella } = await previa(e, cuenta, archivo, usuario, datos);
  const envio = { usuario, clave: unico('extracto') };
  const { status, body } = await enviar(e, `cuentas/${cuenta}/extractos`, archivo, { huella, ...datos }, envio);
  if (status !== 201) throw new Error(`Guardar el extracto respondió ${status}: ${JSON.stringify(body)}`);
  return body.data;
}

let bancos = 0;
export const nombreDeBanco = () => `Banco inventado ${(bancos += 1)}`;

export async function crearCuentaBancaria(
  e: Entorno,
  usuario: number,
  codigos: string[],
  extra: Fila = {},
): Promise<string> {
  const cuentas = [];
  for (const codigo of codigos) cuentas.push(String(await cuentaPorCodigo(e, codigo)));
  const creada = await e.ok('post', `${CONC}/cuentas`, { nombre: nombreDeBanco(), cuentas, ...extra }, { usuario });
  return creada.id;
}

/** Asiento con los datos que en la aplicación pone cada documento: de quién es o qué pago al tutor registra. */
export async function asentarDe(
  e: Entorno,
  fecha: string,
  filas: Array<[string, number]>,
  cabecera: Fila = {},
): Promise<number> {
  const movimientos = [];
  for (const [codigo, importe] of filas) {
    const id_cuenta = String(await cuentaPorCodigo(e, codigo));
    movimientos.push({ id_cuenta, debe: Math.max(importe, 0), haber: Math.max(-importe, 0) });
  }
  const transaccion = { tipo_transaccion: 'GENERAL', fecha_transaccion: fecha, glosa: 'Prueba', ...cabecera };
  const data = await e.ok('post', ASIENTO, { transaccion, movimientos });
  return Number(data.transaccion.id_transaccion);
}

/** Cobro de un alumno que entró al banco o por QR. */
export const cobrar = (e: Entorno, fecha: string, importe: number, alumno?: number, cuenta = QR): Promise<number> =>
  asentarDe(
    e,
    fecha,
    [
      [cuenta, importe],
      ['4.1.01.001', -importe],
    ],
    alumno ? { id_cliente: alumno } : {},
  );

export async function movimientoDe(e: Entorno, idTransaccion: number, codigo = QR): Promise<string> {
  const [{ id }] = await e.sql(
    `SELECT m.id_movimiento::text AS id FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.cuenta c USING (id_cuenta)
      WHERE m.id_transaccion = $1 AND c.codigo = $2`,
    [idTransaccion, codigo],
  );
  return id;
}

export const movimientosDelBanco = (e: Entorno, cuenta: string): Promise<Fila[]> =>
  e.sql(
    `SELECT id_movimiento_banco::text AS id, fecha::text, importe::float8, referencia, detalle, ocurrencia FROM contabilidad.movimiento_banco
      WHERE id_cuenta_bancaria = $1 AND vigente ORDER BY fecha, id_movimiento_banco`,
    [cuenta],
  );

export async function crearAlumno(e: Entorno, nombres: string, apellidos: string): Promise<number> {
  const id = await crearPersona(e, nombres);
  await e.sql(`UPDATE persona.persona SET apellidos = $2 WHERE id_persona = $1`, [id, apellidos]);
  await e.sql(
    `INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES ($1, 'UNIVERSITARIO', 'Derecho', 2025)`,
    [id],
  );
  return id;
}
