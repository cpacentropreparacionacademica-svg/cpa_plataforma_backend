import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { leerCsv } from '../cobranza/cobranza';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('deudas_caja');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

describe('Rebajar una deuda', () => {
  it('hasta el límite sobre el importe original, sumando las anteriores; por encima espera a otra persona', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const rebajar = (importe: string, datos: Fila = {}, quien = s.cajero) =>
      s.caja('rebajas', { id_partida, importe, motivo: 'Dos hermanos', ...datos }, quien);
    // 20 % de Bs 105.
    expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).pendientes[0].rebaja_maxima).toBe('21.00');
    const primera = (await rebajar('15.00')).body.data;
    expect(primera).toMatchObject({ numero: 'RB-2027-0001', estado: 'POR_REVISAR' });
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '15.00' });
    expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).pendientes[0]).toMatchObject({
      ...{ saldo: '90.00', por_revisar: '15.00', rebaja_maxima: '6.00' },
    });
    expect(error(await rebajar('15.00'))).toEqual([409, 'YA_EXISTE']);
    const segunda = (await rebajar('6.01')).body.data;
    expect(segunda.estado).toBe('POR_AUTORIZAR');
    // La que espera permiso no baja la deuda.
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '15.00' });
    expect(error(await rebajar('90.01'))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);

    const { version_fila } = segunda;
    expect(error(await s.conta(`rebajas/${segunda.id}/aprobar`, { version_fila }))[0]).toBe(403);
    const aprobada = await s.conta(`rebajas/${segunda.id}/aprobar`, { version_fila }, s.direccion);
    expect(aprobada.body.data).toMatchObject({ estado: 'POR_REVISAR' });
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '21.01' });
    for (const { id } of [primera, segunda]) {
      const { version_fila: vista } = await s.leer(`rebajas/${id}`);
      expect((await s.conta(`rebajas/${id}/revisar`, { version_fila: vista })).body.data.estado).toBe('REVISADA');
    }
    expect(await s.partida(id_partida)).toEqual({ saldo: '83.99', apartado: '0.00' });
    const [{ descuento }] = await s.e.sql(
      `SELECT SUM(debe - haber)::numeric(12,2)::text AS descuento FROM contabilidad.v_movimiento_contable WHERE codigo_cuenta = '4.4.001'`,
    );
    expect(descuento).toBe('21.01');
    // Anularla devuelve la deuda.
    expect((await s.conta(`rebajas/${primera.id}/anular`, { motivo: 'No eran hermanos' })).body.data.estado).toBe(
      'ANULADA',
    );
    expect(await s.partida(id_partida)).toEqual({ saldo: '98.99', apartado: '0.00' });
  });

  it('quien la pidió no la aprueba ni la revisa, y rechazada no cambia nada', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const pedir = async (importe: string, quien: number) =>
      (await s.caja('rebajas', { id_partida, importe, motivo: 'Convenio' }, quien)).body.data;
    const chica = await pedir('5.00', s.contador);
    const grande = await pedir('50.00', s.direccion);
    const { version_fila } = grande;
    expect(error(await s.conta(`rebajas/${grande.id}/aprobar`, { version_fila }, s.direccion))).toEqual([
      403,
      'SEPARACION_DE_FUNCIONES',
    ]);
    expect(error(await s.conta(`rebajas/${chica.id}/revisar`, { version_fila: 1 }))).toEqual([
      403,
      'SEPARACION_DE_FUNCIONES',
    ]);
    const rechazo = await s.conta(`rebajas/${chica.id}/rechazar`, { motivo: 'No corresponde' }, s.contador2);
    expect(rechazo.body.data).toMatchObject({ estado: 'RECHAZADA' });
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '0.00' });
  });

  it('dentro de un cobro: lo que pasa del límite no impide cobrar y se revisa aparte', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const cuerpo = {
      id_estudiante: s.a,
      renglones: [
        { tipo: 'DEUDA', id_partida, importe: '50.00', rebaja: { importe: '55.00', motivo: 'No puede pagar' } },
      ],
      efectivo: '50.00',
    };
    expect((await s.previa(cuerpo)).body.data).toMatchObject({ total: '50.00', por_autorizar: '55.00' });
    const cobro = await s.cobrarOk(cuerpo);
    const [{ rebaja }] = cobro.renglones;
    expect(rebaja).toMatchObject({ importe: '55.00', estado: 'POR_AUTORIZAR' });
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '50.00' });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await s.partida(id_partida)).toEqual({ saldo: '55.00', apartado: '0.00' });
    const { version_fila } = await s.leer(`rebajas/${rebaja.id}`);
    const aprobada = await s.conta(`rebajas/${rebaja.id}/aprobar`, { version_fila }, s.direccion);
    const cierre = await s.conta(`rebajas/${rebaja.id}/revisar`, { version_fila: aprobada.body.data.version_fila });
    expect(cierre.body.data).toMatchObject({ estado: 'REVISADA' });
    expect(await s.partida(id_partida)).toEqual({ saldo: '0.00', apartado: '0.00' });
  });
});

describe('Castigar una deuda', () => {
  const proponer = (cuerpo: Fila, quien = s.contador) =>
    s.conta('castigos', { motivo: 'Nunca volvió a responder', ...cuerpo }, quien);

  it('contabilidad propone, dirección aprueba, y si después paga es un ingreso', async () => {
    const { id_partida, numero } = await s.deber(s.a, HORAS[0]);
    const cuerpo = { id_estudiante: s.a, partidas: [{ id_partida, importe: '100.00' }] };
    expect((await proponer(cuerpo, s.cajero)).status).toBe(403);
    expect((await proponer({ ...cuerpo, partidas: [{ id_partida, importe: '105.01' }] })).status).toBe(422);
    const { data: castigo } = (await proponer(cuerpo)).body;
    expect(castigo).toMatchObject({ numero: 'CD-2027-0001', estado: 'PROPUESTO', partidas: [{ documento: numero }] });
    // Uno solo es igual que en la lista, con lo que puede hacer cada quien.
    for (const [quien, acciones] of [
      [s.contador, []],
      [s.direccion, ['APROBAR', 'RECHAZAR']],
    ] as Array<[number, string[]]>) {
      const uno = await s.leer(`castigos/${castigo.id}`, quien);
      expect(uno).toMatchObject({ numero: 'CD-2027-0001', acciones });
      expect((await s.leer('castigos', quien)).castigos).toEqual([uno]);
    }
    const abrir = (id: string, usuario: number) =>
      s.e.llamar('get', `contabilidad/castigos/${id}`, undefined, { usuario });
    expect((await abrir(castigo.id, s.cajero)).status).toBe(403);
    expect((await abrir('999999', s.contador)).status).toBe(404);
    // Propuesto todavía lo debe, y no se propone dos veces.
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '0.00' });
    expect(error(await proponer(cuerpo, s.contador2))).toEqual([409, 'YA_EXISTE']);
    const aprobar = (quien: number) => s.conta(`castigos/${castigo.id}/aprobar`, {}, quien);
    expect((await aprobar(s.contador)).status).toBe(403);
    expect((await aprobar(s.contador2)).status).toBe(403);
    expect((await s.leer(`por-revisar?tipo=CASTIGO`, s.direccion)).documentos).toMatchObject([
      { id: castigo.id, importe: '100.00', acciones: ['REVISAR', 'RECHAZAR'] },
    ]);
    const juntos = await Promise.all([aprobar(s.direccion), aprobar(s.direccion)]);
    expect(juntos.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await s.partida(id_partida)).toEqual({ saldo: '5.00', apartado: '0.00' });
    const saldos = async () => [await s.saldo('5.13.004'), await s.saldo('4.5.004')];
    expect(await saldos()).toEqual(['100.00', '0.00']);

    const alumno = await s.verCaja(`cobrar/alumnos/${s.a}`);
    expect(alumno).toMatchObject({ debe: '5.00', castigadas: [{ id: castigo.id, saldo: '100.00' }] });
    expect((await s.leer('deudas?castigadas=true')).alumnos).toMatchObject([{ id: s.a, castigado: '100.00' }]);
    const pagar = (importe: string) =>
      s.cobrar({
        ...{ id_estudiante: s.a, renglones: [{ tipo: 'CASTIGADA', id_castigo: castigo.id, importe }] },
        ...{ efectivo: importe, es_otra: true },
      });
    const cobro = (await pagar('60.00')).body.data;
    expect(error(await pagar('40.01'))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);
    const anular = () => s.conta(`transaccion/${id_asiento}/revert`, { motivo: 'Al revés' }, s.contador2);
    const [{ id_asiento }] = await s.e.sql(`SELECT id_transaccion::text AS id_asiento FROM contabilidad.castigo_deuda`);
    expect(error(await anular())).toEqual([409, 'CASTIGO_CON_COBROS']);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await saldos()).toEqual(['100.00', '60.00']);
    expect(await s.partida(id_partida)).toEqual({ saldo: '5.00', apartado: '0.00' });
    expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo: 'No era suyo' })).status).toBe(200);
    expect((await anular()).status).toBeLessThan(300);
    expect(await s.partida(id_partida)).toEqual({ saldo: '105.00', apartado: '0.00' });
    expect(await saldos()).toEqual(['0.00', '0.00']);
    expect((await s.leer('castigos')).castigos).toMatchObject([{ estado: 'ANULADO', acciones: [] }]);
  });

  it('quien cobra no lee por qué se castigó o se rebajó una deuda', async () => {
    const MARCA = 'ZZMARCA';
    const motivo = `${MARCA} asunto interno`;
    const [una, dos] = [await s.deber(s.a, HORAS[0]), await s.deber(s.a, HORAS[1])];
    // Una rebaja de contabilidad con su check, otra rechazada, y una revertida.
    const rebajar = async (id_partida: string, importe: string) =>
      (await s.caja('rebajas', { id_partida, importe, motivo }, s.contador2)).body.data;
    const conVersion = async (id: string, que: string, cuerpo: Fila = {}) =>
      s.contaOk(`rebajas/${id}/${que}`, {
        version_fila: (await s.leer(`rebajas/${id}`)).version_fila,
        ...cuerpo,
      });
    const hecha = await rebajar(una.id_partida, '5.00');
    await conVersion(hecha.id, 'revisar');
    await conVersion((await rebajar(una.id_partida, '4.00')).id, 'rechazar', { motivo });
    await s.contaOk(`rebajas/${hecha.id}/anular`, { motivo });

    const castigar = async (id_partida: string, importe: string) => {
      const partidas = [{ id_partida, importe }];
      const { data } = (await proponer({ id_estudiante: s.a, partidas, motivo })).body;
      const aprobado = await s.conta(`castigos/${data.id}/aprobar`, { motivo }, s.direccion);
      expect(aprobado.status).toBe(200);
      return aprobado.body.data;
    };
    const vuelve = await castigar(dos.id_partida, '20.00');
    await s.contaOk(`transaccion/${vuelve.id_asiento}/revert`, { motivo }, s.contador2);
    const castigo = await castigar(una.id_partida, '100.00');

    const vistos: Fila[] = [];
    const ver = async (ruta: string) => {
      const visto = await s.verCaja(ruta);
      vistos.push(visto);
      return visto;
    };
    const alumno = await ver(`cobrar/alumnos/${s.a}`);
    expect(alumno.castigadas).toEqual([{ id: castigo.id, concepto: castigo.numero, saldo: '100.00' }]);
    const cuerpo = (importe: string) => ({
      id_estudiante: s.a,
      renglones: [
        { tipo: 'CASTIGADA', id_castigo: castigo.id, importe },
        { tipo: 'DEUDA', id_partida: dos.id_partida, importe: '10.00' },
      ],
      efectivo: (Number(importe) + 10).toFixed(2),
    });
    vistos.push((await s.previa(cuerpo('30.00'))).body, (await s.cobrar(cuerpo('100.01'))).body);
    const cobro = await s.cobrarOk(cuerpo('30.00'));
    vistos.push(cobro, (await s.cobrar(cuerpo('30.00'))).body);
    for (const ruta of ['cobros', `cobros/${cobro.id}`, 'movimientos', 'resumen', 'cobrar/alumnos?buscar=an']) {
      await ver(ruta);
    }
    expect(JSON.stringify(vistos)).not.toContain(MARCA);
    // Quien lo lleva sí lo lee.
    expect(JSON.stringify(await s.leer(`castigos/${castigo.id}`))).toContain(MARCA);
  });

  it('una deuda que nace de una reversión no muestra su glosa a quien cobra', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const { id_transaccion: otro } = await s.darSaldo(s.b, 1);
    // Los asientos no se tocan: se salta esa protección solo para llegar a este caso.
    await s.e.sql(`DO $do$ BEGIN
      SET LOCAL session_replication_role = replica;
      UPDATE contabilidad.transaccion t SET id_transaccion_revertida = ${Number(otro)}, motivo_reversion = 'Prueba',
             fecha_reversion = now(), id_usuario_reversion = ${s.contador} FROM contabilidad.partida_abierta p
       WHERE p.id_transaccion = t.id_transaccion AND p.id_partida = ${Number(id_partida)};
    END $do$`);
    const [pendiente] = (await s.verCaja(`cobrar/alumnos/${s.a}`)).pendientes;
    expect(pendiente).toMatchObject({ id_partida, concepto: 'Saldo de un asiento anulado' });
  });

  it('si pagó mientras tanto no se castiga: se rechaza y se vuelve a proponer', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const cuerpo = { id_estudiante: s.a, partidas: [{ id_partida, importe: '105.00' }] };
    // Quien aprueba no propone.
    expect((await proponer(cuerpo, s.direccion)).status).toBe(403);
    const { id } = (await proponer(cuerpo)).body.data;
    await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'DEUDA', id_partida, importe: '10.00' }], efectivo: '10.00' },
    });
    expect(error(await s.conta(`castigos/${id}/aprobar`, {}, s.direccion))).toEqual([422, 'CASTIGO_MAYOR_A_LA_DEUDA']);
    const rechazo = await s.conta(`castigos/${id}/rechazar`, {}, s.direccion);
    expect(rechazo.body.data).toMatchObject({ estado: 'RECHAZADO' });
    expect((await proponer({ ...cuerpo, partidas: [{ id_partida, importe: '95.00' }] })).status).toBe(201);
  });

  it('una persona con los dos roles tampoco aprueba lo que propuso', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const ambos = await crearUsuario(s.e, ['CONTADOR', 'DIRECCION']);
    const { id } = (await proponer({ id_estudiante: s.a, partidas: [{ id_partida, importe: '5.00' }] }, ambos)).body
      .data;
    expect(error(await s.conta(`castigos/${id}/aprobar`, {}, ambos))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  });
});

describe('Quién debe', () => {
  it('dice desde cuándo, su último pago y a quién llamar; filtra, ordena y exporta igual', async () => {
    await s.deber(s.a, { ...HORAS[0], fecha: '2027-03-01' }, '55.00');
    await s.deber(s.b, { ...HORAS[1], fecha: '2027-03-29', tutor: 'beto' });
    await s.reloj('2027-04-20T09:00:00');
    await s.e.sql(`UPDATE persona.persona SET telefono = '70000001' WHERE id_persona = $1`, [s.a]);
    await s.e.sql(
      `WITH p AS (INSERT INTO persona.persona (nombres, apellidos, telefono) VALUES ('=Mamá', 'De Prueba', '70000002') RETURNING id_persona),
            f AS (INSERT INTO persona.persona_padre (id_persona) SELECT id_persona FROM p RETURNING id_padre)
       INSERT INTO persona.estudiante_padre (id_padre, id_estudiante) SELECT id_padre, $1 FROM f`,
      [s.a],
    );
    const { total, totales, alumnos } = await s.leer('deudas?orden=antiguedad');
    expect([total, totales.saldo]).toEqual([2, '160.00']);
    expect(alumnos).toMatchObject([
      {
        ...{ id: s.a, saldo: '55.00', mas_antigua: LUNES, dias: 50, telefono: '70000001', de_31_a_60: '55.00' },
        ultimo_pago: { fecha: LUNES, importe: '50.00' },
        responsable: { nombre: '=Mamá De Prueba', telefono: '70000002' },
      },
      { id: s.b, saldo: '105.00', dias: 22, ultimo_pago: null, responsable: null },
    ]);
    // Los mismos datos para llamar en la ficha de cada uno.
    for (const { id, telefono, responsable } of alumnos) {
      expect(await s.leer(`deudas/${id}`)).toMatchObject({ telefono, responsable });
      expect(await s.leer(`deudas/${id}/estado-de-cuenta`)).toMatchObject({ telefono, responsable });
    }
    const ids = async (filtro: string) => (await s.leer(`deudas?${filtro}`)).alumnos.map(({ id }: Fila) => id);
    expect(await ids('orden=deuda')).toEqual([s.b, s.a]);
    expect(await ids('tramo=de_31_a_60')).toEqual([s.a]);
    expect(await ids('desde_dias=30')).toEqual([s.a]);
    expect(await ids(`tutor=${s.tutorBeto}`)).toEqual([s.b]);
    expect(await ids('castigadas=true')).toEqual([]);
    for (const malo of ['tramo=x', 'desde_dias=x', 'tutor=x', 'orden=x', 'castigadas=x', 'otro=1']) {
      const { status } = await s.e.llamar('get', `contabilidad/deudas?${malo}`, undefined, { usuario: s.contador });
      expect([malo, status]).toEqual([malo, 400]);
    }
    const csv = await s.e.llamar('get', 'contabilidad/deudas/exportar?tramo=de_31_a_60', undefined, {
      usuario: s.contador,
    });
    expect(csv.headers['content-type']).toContain('text/csv');
    const { filas } = leerCsv(csv.text);
    // Una hoja de cálculo no debe ejecutar un nombre.
    expect(filas).toMatchObject([{ telefono: '70000001', responsable: `'=Mamá De Prueba`, saldo: '55.00' }]);
    expect((await s.e.llamar('get', 'contabilidad/deudas/exportar', undefined, { usuario: s.cajero })).status).toBe(
      403,
    );

    // Un cobro sin check ya cuenta como pago y ya no lo debe.
    const [{ id_partida }] = await s.e.sql(
      `SELECT id_partida::text FROM contabilidad.partida_abierta WHERE id_estudiante = $1 AND saldo > 0`,
      [s.b],
    );
    await s.cobrarOk({
      ...{ id_estudiante: s.b, renglones: [{ tipo: 'DEUDA', id_partida, importe: '105.00' }], efectivo: '105.00' },
    });
    expect((await s.leer('deudas?orden=nombre')).alumnos.find(({ id }: Fila) => id === s.b)).toMatchObject({
      ...{ saldo: '0.00', por_revisar: '105.00', ultimo_pago: { fecha: '2027-04-20', importe: '105.00' } },
    });
    expect(await s.leer('cobranza')).toMatchObject({
      cobros_por_revisar: { cobros: 1, importe: '105.00' },
      deuda_por_revisar: '105.00',
    });
  });

  it('la rendición de los tutores no cambia', async () => {
    await s.deber(s.a, HORAS[0]);
    expect(
      (await s.e.llamar('get', 'contabilidad/rendicion', undefined, { usuario: s.contador, clave: clave() })).status,
    ).toBe(200);
  });
});
