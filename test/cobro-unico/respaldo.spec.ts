import type { Response } from 'supertest';
import { AnulacionService, GanchoAnulacion } from '../../src/modules/contabilidad/asiento/anulacion.service';
import { RESPALDO_AL_ANULAR } from '../../src/modules/cobros/deudas/saldo-respaldado';
import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const motivo = 'Se cobró mal';
const MARTES = '2027-03-02';

/** Nadie deshace un cobro dejando sin dinero a una clase que ya contó con él. */
describe('Lo que una clase declaró pagado con saldo sigue teniendo respaldo', () => {
  let s: Ventanilla;
  beforeEach(async () => {
    s = await abrirVentanilla('cobro_respaldo');
  });
  afterEach(async () => {
    try {
      await s.cuadra();
    } finally {
      await s.e.cerrar();
    }
  });

  const anticipo = (importe: string, alumno = s.a) => ({
    ...{ id_estudiante: alumno, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe, es_otra: true },
  });
  const deClase = (idCita: string, importe: string) => ({
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'CLASE', id_cita: idCita, importe }], efectivo: importe },
  });
  const revisado = async (cuerpo: Fila, quien = s.cajero): Promise<Fila> => {
    const cobro = await s.cobrarOk(cuerpo, quien);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    return s.leer(`cobros/${cobro.id}`);
  };
  const anular = (id: string, quien = s.contador) => s.conta(`cobros/${id}/anular`, { motivo }, quien);
  const rechazo = ({ status, body }: Response) => ({ status, code: body.error?.code, clases: body.error?.clases });
  const falta = (...clases: Fila[]) => ({
    ...{ status: 409, code: 'SALDO_YA_DECLARADO' },
    clases: clases.map(({ id, numero }) => ({ id_declaracion: id, numero })),
  });
  /** Empieza y termina a su hora; `cierra` la declara como se le diga. */
  const dictada = async (idCita: string, fecha = LUNES) => {
    const como = () => ({ usuario: s.ana, clave: clave() });
    await s.reloj(`${fecha}T15:00:00`);
    await s.e.ok('post', `tutor/citas/${idCita}/iniciar`, { version: 1 }, como());
    await s.reloj(`${fecha}T16:30:00`);
    return (pago: Fila) =>
      s.e.llamar(
        'post',
        `tutor/citas/${idCita}/cerrar`,
        { version: 2, alumnos: [{ id: s.a, falta: false, ...pago }] },
        como(),
      );
  };
  const corregirADebe = async ({ id }: Fila) => {
    const [cita] = await s.e.sql(
      `SELECT c.id_cita::text AS id, c.version_registro AS version FROM servicios_educativos.cita c
         JOIN contabilidad.declaracion_cobro d USING (id_cita) WHERE d.id_declaracion = $1`,
      [id],
    );
    return s.e.llamar(
      'post',
      `tutor/citas/${cita.id}/corregir`,
      { version: cita.version, alumnos: [{ id: s.a, falta: false, debe: '105.00' }] },
      { usuario: s.ana, clave: clave() },
    );
  };

  it('un cobro sin check que usa ese saldo también cuenta, aunque quede el anticipo de otra clase', async () => {
    const { id_partida } = await s.deber(s.a);
    const cita = await s.crear({ fecha: '2027-03-03' });
    await revisado(deClase(cita.id_cita, '105.00'));
    const suelto = await revisado(anticipo('50.00'));
    const usa = await s.cobrarOk({
      id_estudiante: s.a,
      renglones: [{ tipo: 'DEUDA', id_partida, importe: '50.00' }],
      ...{ saldo_a_favor: '50.00', es_otra: true },
    });
    const respuesta = await anular(suelto.id);
    expect(rechazo(respuesta)).toEqual(falta());
    expect(respuesta.body.error.cobros).toEqual([{ id: usa.id, numero: usa.numero }]);
    expect(respuesta.body.message).toContain(`${usa.numero}: obsérvalo primero`);
    expect((await anular(usa.id)).status).toBe(200);
    expect((await anular(suelto.id)).status).toBe(200);
  });

  it('anular con el check dado y revertir su asiento dicen qué clase lo usa, y observarla abre la salida', async () => {
    const cobro = await revisado(anticipo('105.00'));
    const clase = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }]);
    const revertir = () => s.conta(`transaccion/${cobro.id_asiento}/revert`, { motivo }, s.contador2);
    const respuesta = await anular(cobro.id);
    expect(rechazo(respuesta)).toEqual(falta(clase));
    expect(respuesta.body.message).toContain(`${clase.numero}: obsérvala primero`);
    expect(rechazo(await revertir())).toEqual(falta(clase));
    expect(await s.leer(`cobros/${cobro.id}`)).toMatchObject({ estado: 'REVISADO' });

    const { version_fila } = await s.leer(`declaraciones/${clase.id}`);
    expect((await s.conta(`declaraciones/${clase.id}/observar`, { motivo, version_fila })).status).toBe(200);
    // Observada todavía cuenta con ese dinero: falta que quien la declaró la corrija.
    expect(rechazo(await anular(cobro.id))).toEqual(falta(clase));
    expect((await corregirADebe(clase)).status).toBe(200);
    expect((await anular(cobro.id)).status).toBe(200);
    expect((await s.confirmar(await s.leer(`declaraciones/${clase.id}`))).status).toBe(200);
    expect((await s.leer(`deudas/${s.a}`)).pendientes).toMatchObject([{ saldo: '105.00' }]);
  });

  it('sin el check tampoco: ni quien cobró lo anula ni lo corrige por menos, ni lo anula contabilidad', async () => {
    const { id_cita } = await s.crear({});
    const cobro = await s.cobrarOk(deClase(id_cita, '105.00'));
    const cierra = await dictada(id_cita);
    expect((await cierra({ saldo_a_favor: '105.00' })).status).toBe(200);
    const clase = await s.declaracion(id_cita);
    const { version_fila } = cobro;
    const propio = (ruta: string, cuerpo: Fila) =>
      s.caja(`cobros/${cobro.id}/${ruta}`, { motivo, version_fila, ...cuerpo });
    // Quien cobró no puede observar la clase: se le dice a quién avisar.
    for (const respuesta of [await propio('anular', {}), await propio('corregir', anticipo('105.00'))]) {
      expect(rechazo(respuesta)).toEqual(falta(clase));
      expect(respuesta.body.message).toContain(`${clase.numero}: avisa a contabilidad para que la observe`);
      expect(respuesta.body.message).not.toContain('obsérvala');
    }
    expect(rechazo(await anular(cobro.id))).toEqual(falta(clase));
    expect(await s.verCaja(`cobros/${cobro.id}`)).toMatchObject({ estado: 'POR_REVISAR', version: 1 });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect((await s.confirmar(clase)).status).toBe(200);
  });

  it('un recibo de cobro directo que dejó saldo tampoco se anula', async () => {
    await s.deber(s.a, HORAS[0]);
    const { id } = await s.contaOk(`deudas/${s.a}/cobros`, { efectivo: '210.00', queda_a_favor: '105.00' });
    const clase = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], HORAS[2]);
    expect(rechazo(await s.conta(`recibos/${id}/anular`, { motivo }))).toEqual(falta(clase));
    expect((await s.confirmar(clase)).status).toBe(200);
  });

  it('si el dinero que queda alcanza, se anula; si no, solo nombra las clases que hacen falta', async () => {
    const [uno, dos, tres] = [
      ...[await revisado(anticipo('105.00')), await revisado(anticipo('105.00')), await revisado(anticipo('60.00'))],
    ];
    await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], HORAS[0]);
    const ultima = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], HORAS[1]);
    expect((await anular(tres.id)).status).toBe(200);
    expect(rechazo(await anular(uno.id))).toEqual(falta(ultima));
    expect(rechazo(await anular(dos.id))).toEqual(falta(ultima));
  });

  it('devolver una clase que se pagó con saldo no se confunde con quitarle el dinero', async () => {
    await revisado(anticipo('105.00'));
    const clase = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }]);
    expect((await s.confirmar(clase)).status).toBe(200);
    expect((await s.conta(`declaraciones/${clase.id}/devolver`, { motivo })).status).toBe(200);
  });

  it('una clase pagada con su propio anticipo se cierra y se confirma aunque a otra le falte su dinero', async () => {
    const cobro = await revisado(anticipo('105.00'));
    const sinDinero = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], HORAS[0]);
    // Un hueco de antes de esta regla: el cobro se anuló y la clase sigue declarada.
    const { ganchos } = s.e.app.get(AnulacionService) as unknown as { ganchos: GanchoAnulacion[] };
    const donde = ganchos.indexOf(RESPALDO_AL_ANULAR);
    expect(donde).toBeGreaterThan(0);
    ganchos.splice(donde, 1);
    expect((await anular(cobro.id)).status).toBe(200);
    ganchos.push(RESPALDO_AL_ANULAR);

    const { id_cita } = await s.crear({ fecha: MARTES });
    await revisado(deClase(id_cita, '105.00'));
    const cierra = await dictada(id_cita, MARTES);
    expect((await cierra({ saldo_a_favor: '105.00' })).status).toBe(200);
    // Lo pagado para esta clase no sirve para la otra, ni con otra fecha.
    const otra = await s.confirmar(sinDinero, { fecha_contable: MARTES });
    expect(error(otra)).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    // Lo que ya faltaba no impide deshacer un cobro que nadie usó.
    const ajeno = await s.cobrarOk({
      id_estudiante: s.a,
      renglones: [{ tipo: 'ANTICIPO', importe: '10.00' }],
      qr: '10.00',
      referencia_qr: 'QR-1',
    });
    expect((await anular(ajeno.id)).status).toBe(200);
    expect((await s.confirmar(await s.declaracion(id_cita))).status).toBe(200);
  });
});
