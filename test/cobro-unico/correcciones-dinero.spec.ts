import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const motivo = 'Se cobró mal';
const PROPIO = [409, 'SEPARACION_DE_FUNCIONES'];

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_correcciones_dinero');
});
afterEach(async () => {
  try {
    await s.cuadra();
  } finally {
    await s.e.cerrar();
  }
});

const anticipo = (importe: string) => ({
  ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe, es_otra: true },
});
const clases = async () => (await s.verCaja(`cobrar/alumnos/${s.a}`)).clases as Fila[];

describe('Con el check dado, no lo deshace quien lo hizo', () => {
  it('un cobro: ni anulándolo ni revirtiendo su asiento; antes del check, sí', async () => {
    const suyo = await s.cobrarOk(anticipo('30.00'), s.contador2);
    expect((await s.leer(`cobros/${suyo.id}`, s.contador2)).acciones).toEqual(['CORREGIR', 'ANULAR']);
    expect((await s.conta(`cobros/${suyo.id}/anular`, { motivo }, s.contador2)).status).toBe(200);

    const cobro = await s.cobrarOk(anticipo('300.00'), s.contador2);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    const visto = await s.leer(`cobros/${cobro.id}`, s.contador2);
    expect(visto.acciones).toEqual([]);
    expect(error(await s.conta(`cobros/${cobro.id}/anular`, { motivo }, s.contador2))).toEqual(PROPIO);
    expect(error(await s.conta(`transaccion/${visto.id_asiento}/revert`, { motivo }, s.contador2))).toEqual(PROPIO);
    const enBandeja = async (quien: number) =>
      (await s.leer('por-revisar?estado=REVISADO&tipo=COBRO', quien)).documentos.map(({ acciones }: Fila) => acciones);
    expect(await enBandeja(s.contador2)).toEqual([[]]);
    expect(await enBandeja(s.contador)).toEqual([['ANULAR']]);
    expect((await s.leer(`cobros/${cobro.id}`)).acciones).toEqual(['ANULAR']);
    expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo })).status).toBe(200);
  });

  it('una rebaja y un castigo, tampoco quien los pidió', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const pedida = (await s.caja('rebajas', { id_partida, importe: '5.00', motivo }, s.contador2)).body.data;
    const { id, version_fila } = pedida;
    expect((await s.conta(`rebajas/${id}/revisar`, { version_fila })).status).toBe(200);
    const rebaja = await s.leer(`rebajas/${id}`, s.contador2);
    expect(rebaja.acciones).toEqual([]);
    expect(error(await s.conta(`rebajas/${id}/anular`, { motivo }, s.contador2))).toEqual(PROPIO);
    expect(error(await s.conta(`transaccion/${rebaja.id_asiento}/revert`, { motivo }, s.contador2))).toEqual(PROPIO);
    expect((await s.leer(`rebajas/${id}`)).acciones).toEqual(['ANULAR']);

    const partidas = [{ id_partida, importe: '100.00' }];
    const castigo = await s.contaOk('castigos', { id_estudiante: s.a, partidas, motivo }, s.contador2);
    const { id_asiento } = (await s.conta(`castigos/${castigo.id}/aprobar`, {}, s.direccion)).body.data;
    expect(error(await s.conta(`transaccion/${id_asiento}/revert`, { motivo }, s.contador2))).toEqual(PROPIO);
    expect((await s.conta(`transaccion/${id_asiento}/revert`, { motivo })).status).toBeLessThan(300);
    expect((await s.conta(`rebajas/${id}/anular`, { motivo })).status).toBe(200);
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '0.00' });
  });
});

describe('Lo que se ve es lo que se revisa', () => {
  it.each(['aprobar', 'rechazar'])('%s la rebaja de un cobro sube la versión del cobro', async (paso) => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const rebaja = { importe: '65.00', motivo };
    const { id } = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'DEUDA', id_partida, importe: '40.00', rebaja }] },
      efectivo: '40.00',
    });
    const visto = await s.leer(`cobros/${id}`);
    const [{ id: idRebaja }] = visto.rebajas ?? [visto.renglones[0].rebaja];
    const { version_fila } = await s.leer(`rebajas/${idRebaja}`, s.direccion);
    const cuerpo = paso === 'aprobar' ? { version_fila } : { motivo };
    const resuelta = await s.conta(`rebajas/${idRebaja}/${paso}`, cuerpo, s.direccion);
    expect(resuelta.status).toBe(200);
    const antiguo = await s.conta(`cobros/${id}/revisar`, { version_fila: visto.version_fila });
    expect(error(antiguo)).toEqual([409, 'VERSION_DESACTUALIZADA']);
    const ahora = await s.leer(`cobros/${id}`);
    expect(ahora).toMatchObject({ version: 1, version_fila: visto.version_fila + 1, estado: 'POR_REVISAR' });
    expect(ahora.historial).toHaveLength(visto.historial.length);
    expect((await s.conta(`cobros/${id}/revisar`, { version_fila: ahora.version_fila })).status).toBe(200);
    expect((await s.partida(id_partida)).saldo).toBe(paso === 'aprobar' ? '0.00' : '65.00');
  });

  it('la misma clave con otro contenido dice qué cobro se registró, y solo a quien lo registró', async () => {
    const llave = clave();
    const { id, numero } = (await s.cobrar(anticipo('30.00'), s.cajero, llave)).body.data;
    // Uno más nuevo del mismo alumno, que no es ese.
    await s.cobrarOk(anticipo('31.00'));
    const distinto = await s.cobrar(anticipo('32.00'), s.cajero, llave);
    expect(error(distinto)).toEqual([409, 'IDEMPOTENCIA_CONTENIDO_DISTINTO']);
    expect(distinto.body.error.cobro).toEqual({ id, numero });
    // Las claves son de cada persona: para otra, esa no se usó.
    expect((await s.cobrar(anticipo('33.00'), s.cajero2, llave)).status).toBe(201);
    // Si con esa clave se hizo otra cosa, no se inventa un cobro.
    const otra = clave();
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const rebaja = { id_partida, importe: '1.00', motivo };
    const pedida = await s.e.llamar('post', 'caja/rebajas', rebaja, { usuario: s.cajero, clave: otra });
    expect(pedida.status).toBe(201);
    const ajena = await s.cobrar(anticipo('34.00'), s.cajero, otra);
    expect(error(ajena)).toEqual([409, 'IDEMPOTENCIA_CONTENIDO_DISTINTO']);
    expect(ajena.body.error.cobro).toBeNull();
  });

  it('también si el cobro está observado', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const rebaja = { importe: '65.00', motivo };
    const renglones = [{ tipo: 'DEUDA', id_partida, importe: '40.00', rebaja }];
    const { id } = await s.cobrarOk({ id_estudiante: s.a, renglones, efectivo: '40.00' });
    const { version_fila } = (await s.conta(`cobros/${id}/observar`, { motivo })).body.data;
    const [{ id: idRebaja }] = await s.e.sql(`SELECT id_rebaja::text AS id FROM contabilidad.rebaja_deuda`);
    expect((await s.conta(`rebajas/${idRebaja}/rechazar`, { motivo }, s.direccion)).status).toBe(200);
    expect(await s.leer(`cobros/${id}`)).toMatchObject({ estado: 'OBSERVADO', version_fila: version_fila + 1 });
  });

  it('un producto vendido a otro precio lleva el de lista del momento, y se puede vender', async () => {
    const [bien, igual] = [await s.producto(5), await s.producto(5)];
    const [{ lista }] = await s.e.sql(
      `SELECT precio_referencia::numeric(12,2)::text AS lista FROM inventario.bien WHERE id_bien = $1`,
      [bien],
    );
    const { id } = await s.cobrarOk({
      renglones: [
        { tipo: 'PRODUCTO', id_bien: bien, cantidad: '2', precio: '0.50' },
        { tipo: 'PRODUCTO', id_bien: igual, cantidad: '1' },
      ],
      efectivo: '100.00',
    });
    await s.e.sql(`UPDATE inventario.bien SET precio_referencia = precio_referencia + 9`);
    expect((await s.leer(`cobros/${id}`)).renglones).toMatchObject([
      { precio: '0.50', precio_lista: lista },
      { precio: lista, precio_lista: lista },
    ]);
    expect((await s.revisar(id)).status).toBe(200);
  });

  it('en una deuda, lo rebajado y lo castigado van aparte de lo pagado', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const rebaja = { importe: '5.00', motivo };
    const renglones = [{ tipo: 'DEUDA', id_partida, importe: '40.00', rebaja }];
    expect((await s.revisar((await s.cobrarOk({ id_estudiante: s.a, renglones, efectivo: '40.00' })).id)).status).toBe(
      200,
    );
    const castigo = { id_estudiante: s.a, partidas: [{ id_partida, importe: '10.00' }], motivo };
    const { id } = await s.contaOk('castigos', castigo);
    expect((await s.conta(`castigos/${id}/aprobar`, {}, s.direccion)).status).toBe(200);
    const partes = { pagado: '55.00', rebajado: '5.00', castigado: '10.00', saldo: '50.00' };
    expect((await s.leer(`deudas/${s.a}`)).pendientes).toMatchObject([partes]);
    expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).pendientes).toMatchObject([partes]);
  });
});

describe('Las horas compradas y la clase', () => {
  const MARTES = '2027-03-02';
  const deClase = (id_cita: string, importe: string) => ({
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'CLASE', id_cita, importe }], efectivo: importe },
  });
  const dePaquete = async (horas: number) => ({
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'PAQUETE', id_paquete: await s.paquete(horas, 100) }] },
    efectivo: '100.00',
  });

  it('una parte pagada y el resto con horas se cierra como caja lo prometió, sin centavos sueltos', async () => {
    const { id_cita } = await s.crear({ fecha: MARTES });
    expect((await s.revisar((await s.cobrarOk(deClase(id_cita, '50.00'))).id)).status).toBe(200);
    expect((await s.revisar((await s.cobrarOk(await dePaquete(2))).id)).status).toBe(200);
    const [clase] = await clases();
    expect(clase).toMatchObject({ minutos: 90, precio_lista: '105.00', precio: '105.00', pagado: '50.00' });
    expect(clase).toMatchObject({ cubierta: 'TODA', cubierta_minutos: 48, por_pagar: '0.00' });
    const como = () => ({ usuario: s.ana, clave: clave() });
    await s.reloj(`${MARTES}T15:00:00`);
    await s.e.ok('post', `tutor/citas/${id_cita}/iniciar`, { version: 1 }, como());
    await s.reloj(`${MARTES}T16:30:00`);
    const cerrar = (minutos_paquete: number) =>
      s.e.llamar(
        'post',
        `tutor/citas/${id_cita}/cerrar`,
        { version: 2, alumnos: [{ id: s.a, falta: false, minutos_paquete, saldo_a_favor: '50.00' }] },
        como(),
      );
    // Un minuto más de los que hacen falta sí sobra.
    expect(error(await cerrar(49))).toEqual([422, 'DECLARACION_NO_CUADRA']);
    expect((await cerrar(48)).status).toBe(200);
    const declarada = await s.declaracion(id_cita);
    expect(declarada.alumnos).toMatchObject([{ minutos_paquete: 48, valor_paquete: '55.00', saldo_a_favor: '50.00' }]);
    expect((await s.confirmar(declarada)).status).toBe(200);
  });

  it('una clase de hace días que nadie cerró se puede cobrar', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES });
    const siguiente = await s.crear({ fecha: '2027-03-12' });
    await s.reloj('2027-03-10T10:00:00');
    expect((await clases()).map((clase) => clase.id_cita)).toEqual([String(id_cita), String(siguiente.id_cita)]);
    expect((await s.cobrar(deClase(String(id_cita), '105.00'))).status).toBe(201);
  });

  it('con el paquete observado la clase no se cobra otra vez; si se anula, vuelve a faltar', async () => {
    const { id_cita } = await s.crear({ fecha: MARTES });
    const { id } = await s.cobrarOk(await dePaquete(2));
    const cubierta = { cubierta: 'TODA', por_pagar: '0.00' };
    expect(await clases()).toMatchObject([cubierta]);
    const vigentes = async () => (await s.verCaja(`cobrar/alumnos/${s.a}`)).paquetes_vigentes;
    expect(await vigentes()).toMatchObject([{ estado: 'POR_CONFIRMAR', por_revisar: true }]);
    expect((await s.conta(`cobros/${id}/observar`, { motivo })).status).toBe(200);
    expect(await clases()).toMatchObject([cubierta]);
    // Se ve con qué está cubierta, aunque nadie pueda usar esas horas hasta que se corrija.
    expect(await vigentes()).toMatchObject([{ estado: 'OBSERVADO', por_revisar: true, minutos_libres: 120 }]);
    const rechazo = await s.cobrar(deClase(String(id_cita), '105.00'));
    expect(error(rechazo)).toEqual([409, 'CUBIERTA_POR_PAQUETE']);
    expect(rechazo.body.error).toMatchObject({ ...cubierta, index: 0, id_cita: String(id_cita) });
    expect((await s.conta(`cobros/${id}/anular`, { motivo })).status).toBe(200);
    expect(await clases()).toMatchObject([{ cubierta: 'NO', por_pagar: '105.00' }]);
  });

  it('si las horas cubren una parte, el rechazo dice la clase y cuánto falta', async () => {
    const { id_cita } = await s.crear({ fecha: MARTES });
    const paquete = (await dePaquete(1)).renglones;
    const cuerpo = { ...deClase(String(id_cita), '105.00') };
    const rechazo = await s.cobrar({ ...cuerpo, renglones: [...paquete, ...cuerpo.renglones], efectivo: '205.00' });
    expect(error(rechazo)).toEqual([422, 'PAGO_MAYOR_A_LA_CLASE']);
    const { error: detalle, message } = rechazo.body;
    expect(detalle).toMatchObject({ index: 1, id_cita: String(id_cita), cubierta: 'PARTE', faltan: '35.00' });
    expect(detalle).toMatchObject({ por_pagar: '35.00', clase: expect.stringContaining('02/03/2027 15:00') });
    expect(message).toContain(detalle.clase);
  });
});
