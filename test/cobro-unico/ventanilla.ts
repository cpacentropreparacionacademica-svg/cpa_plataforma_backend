import type { Response } from 'supertest';
import { crearLote, crearProducto } from '../etapa1/datos';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Cobros, crearCobros } from '../etapa4/cobros';

export interface Ventanilla extends Cobros {
  cajero: number;
  cajero2: number;
  direccion: number;
  /** Alumna principal de la prueba. */
  a: string;
  b: string;
  cobrar(cuerpo: Fila, usuario?: number, llave?: string): Promise<Response>;
  cobrarOk(cuerpo: Fila, usuario?: number): Promise<Fila>;
  previa(cuerpo: Fila, usuario?: number): Promise<Response>;
  caja(ruta: string, cuerpo?: Fila, usuario?: number): Promise<Response>;
  verCaja(ruta: string, usuario?: number): Promise<Fila>;
  /** El check, con la versión que hay ahora. */
  revisar(id: string, cuerpo?: Fila, usuario?: number): Promise<Response>;
  /** Una clase confirmada que queda debiendo entera. Devuelve su partida. */
  deber(idEstudiante: string, opciones?: Fila, debe?: string): Promise<Fila>;
  partida(id: string): Promise<{ saldo: string; apartado: string }>;
  paquete(horas?: number, precio?: number): Promise<string>;
  producto(cantidad?: number, datos?: Fila): Promise<string>;
  /** Lo que hay en la caja de alguien, en centavos no: como texto. */
  enCaja(usuario?: number): Promise<{ efectivo: string; qr: string }>;
}

export async function abrirVentanilla(nombre: string): Promise<Ventanilla> {
  const s = (await crearCobros(nombre)) as Ventanilla;
  [s.a, s.b] = s.alumnos;
  s.cajero = await crearUsuario(s.e, ['CAJERO']);
  s.cajero2 = await crearUsuario(s.e, ['CAJERO']);
  s.direccion = await crearUsuario(s.e, ['DIRECCION']);
  s.caja = (ruta, cuerpo = {}, usuario = s.cajero) =>
    s.e.llamar('post', `caja/${ruta}`, cuerpo, { usuario, clave: clave() });
  s.verCaja = (ruta, usuario = s.cajero) => s.e.ok('get', `caja/${ruta}`, undefined, { usuario });
  s.cobrar = (cuerpo, usuario = s.cajero, llave = clave()) =>
    s.e.llamar('post', 'caja/cobros', cuerpo, { usuario, clave: llave });
  s.cobrarOk = (cuerpo, usuario = s.cajero) => s.e.ok('post', 'caja/cobros', cuerpo, { usuario, clave: clave() });
  s.previa = (cuerpo, usuario = s.cajero) => s.e.llamar('post', 'caja/cobros/previa', cuerpo, { usuario });
  s.revisar = async (id, cuerpo = {}, usuario = s.contador) => {
    const [{ version_fila }] = await s.e.sql(
      `SELECT version_registro AS version_fila FROM contabilidad.cobro_caja WHERE id_cobro = $1`,
      [id],
    );
    return s.conta(`cobros/${id}/revisar`, { version_fila, ...cuerpo }, usuario);
  };
  s.deber = async (idEstudiante, opciones = {}, debe = '105.00') => {
    const paga = debe === '105.00' ? {} : { efectivo: (105 - Number(debe)).toFixed(2) };
    const declarada = await s.dictar([{ id: idEstudiante, debe, ...paga }], opciones);
    const { status, body } = await s.confirmar(declarada);
    if (status !== 200) throw new Error(JSON.stringify(body));
    const [partida] = await s.e.sql(
      `SELECT id_partida::text AS id FROM contabilidad.partida_abierta p JOIN contabilidad.declaracion_cobro d USING (id_transaccion)
        WHERE d.id_declaracion = $1 AND p.id_estudiante = $2 AND p.entidad_tipo = 'ESTUDIANTE_CXC'`,
      [declarada.id, idEstudiante],
    );
    return { ...declarada, id_partida: partida.id };
  };
  s.partida = async (id) =>
    (
      await s.e.sql(
        `SELECT saldo::numeric(12,2)::text, contabilidad.fn_apartado_partida(id_partida)::numeric(12,2)::text AS apartado
           FROM contabilidad.partida_abierta WHERE id_partida = $1`,
        [id],
      )
    )[0] as { saldo: string; apartado: string };
  s.paquete = async (horas = 10, precio = 500) =>
    (
      await s.e.sql(
        `INSERT INTO servicios_educativos.paquetes_producto_educativo (nombre_paquete, cantidad_horas_paquete, precio_paquete, vigencia_dias)
         VALUES ('Diez horas', $1, $2, 90) RETURNING id_paquete::text AS id`,
        [horas, precio],
      )
    )[0].id;
  s.producto = async (cantidad = 10, datos = {}) => {
    const bien = await crearProducto(s.e, datos);
    if (cantidad) await crearLote(s.e, bien, cantidad, 5);
    return String(bien);
  };
  s.enCaja = async (usuario = s.cajero) =>
    (
      await s.e.sql(
        `SELECT COALESCE(SUM(efectivo), 0)::numeric(12,2)::text AS efectivo, COALESCE(SUM(qr), 0)::numeric(12,2)::text AS qr
           FROM contabilidad.v_movimiento_caja WHERE cajero = $1`,
        [usuario],
      )
    )[0] as { efectivo: string; qr: string };
  return s;
}

/** Otra hora del mismo día, para varias clases en una prueba. */
export const HORAS = [
  { inicio: '08:00', fin: '09:30' },
  { inicio: '10:00', fin: '11:30' },
  { inicio: '12:00', fin: '13:30' },
  { inicio: '15:00', fin: '16:30' },
  { inicio: '17:00', fin: '18:30' },
];
