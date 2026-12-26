import { cuentaPorCodigo, unico } from '../../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../../etapa1/entorno';
import { crearPersonas, fijarHoy, Personas } from '../comun';
import { buscarAvisos } from '../../../src/modules/contabilidad/conciliacion/motor/avisos';
import { Calendario } from '../../../src/modules/contabilidad/conciliacion/motor/fechas';
import { Referencias } from '../../../src/modules/contabilidad/conciliacion/motor/referencias';
import * as c from './comun';

jest.setTimeout(300000);

/** Lo que las pantallas necesitaron al usar la conciliación de verdad. */
const { CONC, QR, csv } = c;
let e: Entorno;
let p: Personas;
let cuenta: string;

beforeEach(async () => {
  fijarHoy('2026-08-10T10:00:00-04:00');
  e = await crearEntorno('conciliacion_pantallas');
  p = await crearPersonas(e);
  cuenta = await c.crearCuentaBancaria(e, p.contador, [QR]);
});
afterEach(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});
const enviar = (ruta: string, cuerpo: Fila) =>
  e.llamar('post', `${CONC}/${ruta}`, cuerpo, { usuario: p.contador, clave: unico('envio') });
const leer = (ruta: string): Promise<Fila> => e.ok('get', `${CONC}/cuentas/${cuenta}/${ruta}`);

it('devolver tal cual el formato de la vista previa guarda el extracto, reconocido o ya guardado', async () => {
  const conDos = (dia: string, ref: string) =>
    Buffer.from(`Fecha;Descripción;Nro. Doc;Débito;Crédito;Saldo\n${dia}/06/2026;QR;${ref};;40,00;1.040,00`);
  const archivos = [
    csv([['2026-06-01', '1', 'QR', 40]]),
    csv([['2026-06-02', '2', 'QR', 40]], 40),
    conDos('03', '3'),
    conDos('04', '4'),
  ];
  const origenes = [];
  for (const archivo of archivos) {
    const { huella, formato, origen_formato } = await c.previa(e, cuenta, archivo, p.contador);
    origenes.push(origen_formato);
    const datos = { huella, formato, aceptar_saltos: true };
    const envio = { usuario: p.contador, clave: unico('extracto') };
    const { status, body } = await c.enviar(e, `cuentas/${cuenta}/extractos`, archivo, datos, envio);
    expect([status, body.error]).toEqual([201, undefined]);
  }
  expect(new Set(origenes)).toEqual(new Set(['RECONOCIDO', 'GUARDADO']));
});

it('las partidas de partida se pueden buscar tan atrás como haga falta', async () => {
  const viejo = await c.movimientoDe(e, await c.cobrar(e, '2025-01-15', 40));
  await c.subir(e, cuenta, csv([['2026-06-01', '1', 'QR', 40]]), p.contador);
  expect((await leer('partidas-iniciales')).movimientos).toEqual([]);
  const amplio = await leer('partidas-iniciales?desde=2025-01-01&hasta=2025-12-31');
  expect(amplio).toMatchObject({ rango: { desde: '2025-01-01', hasta: '2025-12-31' }, hay_mas: false });
  expect(amplio.movimientos).toMatchObject([{ id_movimiento: viejo, anterior: true, trato: null }]);
  const partidas = [{ id_movimiento: viejo, trato: 'EN_TRANSITO' }];
  await e.ok('put', `${CONC}/cuentas/${cuenta}/partidas-iniciales`, { partidas });
  // Lo marcado se ve siempre, sin ampliar el plazo.
  expect((await leer('partidas-iniciales')).movimientos).toMatchObject([{ id_movimiento: viejo }]);
  for (const mal of ['desde=2026-13-01', 'desde=ayer', 'desde=2026-05-02&hasta=2026-05-01']) {
    const { status } = await e.llamar('get', `${CONC}/cuentas/${cuenta}/partidas-iniciales?${mal}`);
    expect([mal, status]).toEqual([mal, 400]);
  }
});

it('dos abonos del mismo día se avisan con una sola fecha', () => {
  const textos = ['2026-11-24', '2026-11-25'].map((segundo) => {
    const banco = ['2026-11-24', segundo].map((fecha, i) => ({
      ...{ id: String(i), fecha, importe: 4000, referencia: null, detalle: 'QR DE HUGO TERRAZAS' },
    }));
    const entrada = {
      ...{ banco, libro: [], alias: [], pagadores: [], conceptos: [], usadas: new Set<string>() },
      ...{ feriados: new Set<string>(), ventana: 7, hasta: null, dias_aviso: 3 },
    };
    const calendario = new Calendario(entrada.feriados);
    return buscarAvisos(entrada, calendario, new Referencias(entrada), new Set(), new Set())[0].texto;
  });
  expect(textos[0]).toContain('Dos abonos iguales de Bs 40,00 el 24/11/2026, con el mismo origen');
  expect(textos[1]).toContain('Dos abonos iguales de Bs 40,00, del 24/11/2026 y del 25/11/2026, con el mismo origen');
});

it('lo emparejado dice de quién es, y se busca sin fijarse en tildes ni en la ñ', async () => {
  const alumno = await c.crearAlumno(e, 'José María', 'Muñoz Ríos');
  const cobro = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40, alumno));
  await c.subir(e, cuenta, csv([['2026-06-01', '1', 'DEPÓSITO', 40]]), p.contador);
  const buscar = async (vista: string, texto: string) =>
    (await leer(`propuestas?vista=${vista}&buscar=${encodeURIComponent(texto)}`)).filas.length;
  for (const texto of ['jose maria', 'MUNOZ', 'Muñoz', 'ríos', 'deposito', '40.00']) {
    expect([texto, await buscar('PROBABLE', texto)]).toEqual([texto, 1]);
  }
  // Se busca en lo que se ve, no en los nombres internos de los datos.
  for (const texto of ['alternativas', 'nadie']) expect([texto, await buscar('PROBABLE', texto)]).toEqual([texto, 0]);

  const [{ id }] = await c.movimientosDelBanco(e, cuenta);
  await enviar(`cuentas/${cuenta}/emparejamientos`, { grupos: [{ banco: [id], libro: [cobro] }] });
  const [{ libro }] = (await leer('emparejamientos')).filas;
  expect(libro).toMatchObject([
    { id: cobro, numero: expect.stringMatching(/^AS-/), personas: ['José María Muñoz Ríos'], referencias: [] },
  ]);
});

it('cada registro desde el banco solo acepta cuentas que le corresponden', async () => {
  const [CAJA, GASTO, INGRESO, PASIVO] = ['1.1.01.001', '5.6.002', '4.2.01.001', '2.1.02.001'];
  const [POR_COBRAR, PATRIMONIO] = ['1.1.03.001', '3.1.001'];
  await c.subir(e, cuenta, csv([['2026-06-01', '1', 'ENTRA', 40], ['2026-06-02', '2', 'SALE', -15]], 100), p.contador); // prettier-ignore
  const [entra, sale] = (await c.movimientosDelBanco(e, cuenta)).map(({ id }) => id);
  const registrar = async (banco: string, clase: string, codigo: string) =>
    enviar(`cuentas/${cuenta}/asientos`, {
      asientos: [{ banco: [banco], clase, id_cuenta: String(await cuentaPorCodigo(e, codigo)), recordar: false }],
    });
  const acepta = async (banco: string, clase: string) => {
    const bien = [];
    for (const codigo of [CAJA, POR_COBRAR, PASIVO, PATRIMONIO, INGRESO, GASTO]) {
      const { status, body } = await registrar(banco, clase, codigo);
      if (status === 201) {
        bien.push(codigo);
        const [grupo] = (await leer('emparejamientos')).filas;
        await enviar(`emparejamientos/${grupo.id_grupo}/deshacer`, { motivo: 'Probar otra' });
      } else expect([status, body.error]).toMatchObject([422, { code: 'CUENTA_NO_CORRESPONDE', field: 'id_cuenta', index: 0 }]); // prettier-ignore
    }
    return bien;
  };
  expect(await acepta(sale, 'COMISION')).toEqual([PASIVO, GASTO]);
  expect(await acepta(sale, 'ITF')).toEqual([PASIVO, GASTO]);
  expect(await acepta(entra, 'INTERES')).toEqual([INGRESO]);
  expect(await acepta(sale, 'INTERES')).toEqual([PASIVO, GASTO]);
  expect(await acepta(entra, 'TRASPASO')).toEqual([CAJA]);
  expect(await acepta(entra, 'OTRO')).toEqual([PASIVO, INGRESO]);
  expect(await acepta(sale, 'OTRO')).toEqual([PASIVO, INGRESO, GASTO]);
  const { body } = await registrar(sale, 'COMISION', CAJA);
  expect(body.message).toBe('Fila 1: Una comisión del banco se registra en una cuenta de gasto o de pasivo.');

  // Una regla aprendida tampoco puede acabar proponiendo Caja.
  await enviar(`cuentas/${cuenta}/asientos`, { asientos: [{ banco: [sale], clase: 'COMISION', id_cuenta: String(await cuentaPorCodigo(e, GASTO)) }] }); // prettier-ignore
  const { 0: regla } = await e.ok('get', `${CONC}/reglas`);
  const cambio = { patron: regla.patron, clase: 'COMISION', id_cuenta: String(await cuentaPorCodigo(e, CAJA)) };
  const editada = await e.llamar('put', `${CONC}/reglas/${regla.id_regla}`, cambio);
  expect([editada.status, editada.body.error.code]).toEqual([422, 'CUENTA_NO_CORRESPONDE']);
});
