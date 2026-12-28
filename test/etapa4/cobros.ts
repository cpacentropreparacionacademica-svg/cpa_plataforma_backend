import type { Response } from 'supertest';
import { CuentasCobrosService } from '../../src/modules/cobros/cuentas-cobros.service';
import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, crearEscenario, Escenario, LUNES } from '../etapa3/agenda';

export interface Cobros extends Escenario {
  /** Segunda persona con el mismo rol: para los choques entre dos contadores. */
  contador2: number;
  /** Como contador, con clave de idempotencia. */
  conta(ruta: string, cuerpo?: Fila, usuario?: number): Promise<Response>;
  /** Como la pantalla: si hay que decir de qué caja sale el efectivo, lo dice y vuelve a enviar. */
  contaConCaja(ruta: string, cuerpo?: Fila, usuario?: number): Promise<Response>;
  contaOk(ruta: string, cuerpo?: Fila, usuario?: number): Promise<Fila>;
  leer(ruta: string, usuario?: number): Promise<Fila>;
  /** Agenda, inicia y cierra una clase de Ana, y devuelve lo que llega a la bandeja. */
  dictar(alumnos: Fila[], opciones?: Dictado): Promise<Fila>;
  declaracion(idCita: string): Promise<Fila>;
  confirmar(declaracion: Fila, recibido?: Fila, usuario?: number): Promise<Response>;
  /** Vende un contador y lo confirma otro: devuelve el paquete ya vigente. */
  vender(idEstudiante: string, datos?: Fila): Promise<Fila>;
  /** Solo vende: queda por confirmar. */
  soloVender(idEstudiante: string, datos?: Fila, usuario?: number): Promise<Fila>;
  confirmarPaquete(paquete: Fila, datos?: Fila, usuario?: number): Promise<Response>;
  /** Un asiento manual que le deja dinero a favor, como si hubiera pagado de más. */
  darSaldo(idEstudiante: string, importe: number, fecha?: string): Promise<Fila>;
  /** Saldo del mayor de una cuenta, en su sentido natural. */
  saldo(codigo: string): Promise<string>;
  cuadra(): Promise<void>;
}

interface Dictado {
  fecha?: string;
  inicio?: string;
  fin?: string;
  finReal?: string;
  tutor?: 'ana' | 'beto';
  aula?: string;
  soloCerrar?: (cerrar: () => Promise<Response>) => Promise<unknown>;
}

export async function crearCobros(nombre: string): Promise<Cobros> {
  const s = (await crearEscenario(nombre)) as Cobros;
  s.contador2 = await crearUsuario(s.e, ['CONTADOR']);
  s.conta = (ruta, cuerpo = {}, usuario = s.contador) =>
    s.e.llamar('post', `contabilidad/${ruta}`, cuerpo, { usuario, clave: clave() });
  let salidas = 0;
  s.contaConCaja = async (ruta, cuerpo, usuario) => {
    const primera = await s.conta(ruta, cuerpo, usuario);
    if (primera.body.error?.code !== 'ELIGE_LA_CAJA') return primera;
    const cajas: Fila[] = [...primera.body.error.cajas, null];
    const caja = cajas[salidas++ % cajas.length];
    const salida = caja
      ? { caja: { id_cajero: caja.id_cajero, id_tienda: caja.id_tienda } }
      : { fuera_de_caja: 'Lo entregó dirección' };
    return s.conta(ruta, { ...cuerpo, ...salida }, usuario);
  };
  s.contaOk = (ruta, cuerpo = {}, usuario = s.contador) =>
    s.e.ok('post', `contabilidad/${ruta}`, cuerpo, { usuario, clave: clave() });
  s.leer = (ruta, usuario = s.contador) => s.e.ok('get', `contabilidad/${ruta}`, undefined, { usuario });
  s.declaracion = async (idCita) => {
    const [{ id }] = await s.e.sql(
      `SELECT id_declaracion AS id FROM contabilidad.declaracion_cobro WHERE id_cita = $1 AND estado <> 'RETIRADA'`,
      [idCita],
    );
    return s.leer(`declaraciones/${id}`);
  };
  s.dictar = async (alumnos, opciones = {}) => {
    const { fecha = LUNES, inicio = '15:00', fin = '16:30', tutor = 'ana', aula = s.aula } = opciones;
    const usuario = tutor === 'ana' ? s.ana : s.beto;
    await s.reloj(`${fecha}T${inicio}:00`);
    const cita = await s.crear({
      ...{ fecha, hora_inicio: inicio, hora_fin: fin, id_aula: aula, alumnos: alumnos.map(({ id }) => id) },
      ...{ id_tutor: tutor === 'ana' ? s.tutorAna : s.tutorBeto },
    });
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, { usuario, clave: clave() });
    await s.reloj(`${fecha}T${opciones.finReal ?? `${fin}:00`}`);
    const cerrar = () =>
      s.e.llamar(
        'post',
        `tutor/citas/${cita.id_cita}/cerrar`,
        { version: 2, alumnos: alumnos.map((alumno) => ({ falta: false, ...alumno })) },
        { usuario, clave: clave() },
      );
    if (opciones.soloCerrar) return (await opciones.soloCerrar(cerrar)) as Fila;
    const { status, body } = await cerrar();
    if (status !== 200) throw new Error(`cerrar respondió ${status}: ${JSON.stringify(body)}`);
    return s.declaracion(cita.id_cita);
  };
  s.confirmar = (declaracion, recibido = {}, usuario = s.contador) => {
    const suma = (campo: string) =>
      (declaracion.alumnos.reduce((t: number, a: Fila) => t + Math.round(Number(a[campo]) * 100), 0) / 100).toFixed(2);
    return s.conta(
      `declaraciones/${declaracion.id}/confirmar`,
      {
        version_fila: declaracion.version_fila,
        efectivo_recibido: suma('efectivo'),
        qr_recibido: suma('qr'),
        ...(Number(recibido.efectivo_recibido ?? suma('efectivo')) === Number(suma('efectivo'))
          ? {}
          : { motivo_diferencia: 'Se contó dos veces' }),
        ...recibido,
      },
      usuario,
    );
  };
  s.soloVender = (idEstudiante, datos = {}, usuario = s.contador2) =>
    s.contaOk(
      'paquetes',
      { id_estudiante: idEstudiante, minutos: 600, precio: '500.00', efectivo: '500.00', es_otra: true, ...datos },
      usuario,
    );
  s.confirmarPaquete = ({ id, version_fila, efectivo, qr }, datos = {}, usuario = s.contador) =>
    s.conta(
      `paquetes/${id}/confirmar`,
      { version_fila, efectivo_recibido: efectivo, qr_recibido: qr, ...datos },
      usuario,
    );
  s.vender = async (idEstudiante, datos = {}) => {
    const { status, body } = await s.confirmarPaquete(await s.soloVender(idEstudiante, datos));
    if (status !== 200) throw new Error(`confirmar el paquete respondió ${status}: ${JSON.stringify(body)}`);
    return body.data;
  };
  s.darSaldo = async (idEstudiante, importe, fecha = LUNES) => {
    const cuentas = s.e.app.get(CuentasCobrosService);
    const [caja, alumno] = await s.e.db.transaction(async (manager) => [
      await cuentas.operativa(manager, 'CAJA'),
      await cuentas.de(manager, 'CXC_ALUMNO', idEstudiante),
    ]);
    const { transaccion } = await s.contaOk('transaccion/con-movimientos', {
      transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: fecha, glosa: 'Pagó de más' },
      movimientos: [
        { id_cuenta: caja, debe: importe, haber: 0 },
        { id_cuenta: alumno, debe: 0, haber: importe },
      ],
    });
    return transaccion;
  };
  s.saldo = async (codigo) =>
    (
      await s.e.sql(
        `SELECT COALESCE(SUM(saldo_natural), 0)::numeric(14,2)::text AS saldo FROM contabilidad.v_movimiento_contable 
          WHERE codigo_cuenta = $1 AND fecha_transaccion >= '2027-01-01'`,
        [codigo],
      )
    )[0].saldo;
  // Una respuesta correcta tras un segundo de espera también es un error de orden.
  const sinInterbloqueos = async () =>
    expect(
      await s.e.sql(`SELECT deadlocks::int AS interbloqueos FROM pg_stat_database WHERE datname = current_database()`),
    ).toEqual([{ interbloqueos: 0 }]);
  s.cuadra = async () => {
    await sinInterbloqueos();
    expect(await descuadres(s.e)).toEqual({});
  };
  return s;
}

export const error = ({ status, body }: Response) => [status, body.error?.code];

export const cerrarMes = (s: Cobros, primerDia: string) =>
  s.e.sql(
    `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
     VALUES (left($1, 7), left($1, 4)::int, substr($1, 6, 2)::int, $1::date, ($1::date + interval '1 month - 1 day')::date, 'CERRADO', now(), 1)`,
    [primerDia],
  );
