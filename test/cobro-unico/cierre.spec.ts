import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { crearCursos } from '../etapa7/cursos';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

describe('Lo cobrado y el cierre de caja', () => {
  let s: Ventanilla;
  beforeAll(async () => {
    s = await abrirVentanilla('cobro_cierre');
    await s.reloj(`${hoyLaPaz()}T10:00:00`);
  });
  afterAll(async () => {
    await s?.cuadra().finally(() => s.e.cerrar());
  });
  const anticipo = (importe: string, quien: number) =>
    s.cobrar(
      {
        ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe, es_otra: true },
      },
      quien,
    );
  const cerrar = (quien: number, contado: string) =>
    s.e.llamar(
      ...(['post', 'caja/cierres', { efectivo_contado: Number(contado), motivo_diferencia: 'Prueba' }] as const),
      {
        usuario: quien,
        clave: clave(),
      },
    );

  it('cobrar y cerrar a la vez: cada cobro queda contado o señalado como posterior', async () => {
    for (let ronda = 0; ronda < 6; ronda += 1) {
      const cajero = await crearUsuario(s.e, ['CAJERO']);
      expect((await anticipo('10.00', cajero)).status).toBe(201);
      const [cierre, ...cobros] = await Promise.all([
        cerrar(cajero, '10.00'),
        ...['1.00', '2.00', '3.00', '4.00'].map((importe) => anticipo(importe, cajero)),
      ]);
      expect([cierre.status, ...cobros.map(({ status }) => status)]).toEqual([201, 201, 201, 201, 201]);
      const [caja] = await s.e.sql(
        `SELECT c.efectivo_esperado::text AS esperado,
                (SELECT SUM(d.efectivo) FROM contabilidad.cierre_caja_movimiento d WHERE d.id_cierre = c.id_cierre)::text AS guardado,
                (c.efectivo_esperado + (SELECT COALESCE(SUM(m.efectivo), 0) FROM contabilidad.v_movimiento_caja m
                                         WHERE m.cajero = $1 AND m.posterior))::text AS con_posteriores
           FROM contabilidad.cierre_caja c WHERE c.id_cajero = $1`,
        [cajero],
      );
      expect(Number(caja.guardado)).toBe(Number(caja.esperado));
      expect(Number(caja.con_posteriores)).toBe(20);
    }
  });

  it('el cierre sale en la bandeja; anular después lo señala y hay que mirarlo otra vez', async () => {
    const cajero = await crearUsuario(s.e, ['CAJERO']);
    const { data: cobro } = (await anticipo('25.00', cajero)).body;
    expect((await cerrar(cajero, '25.00')).status).toBe(201);
    const suyo = async (estado = 'POR_REVISAR') =>
      (await s.leer(`por-revisar?tipo=CIERRE_CAJA&persona=${cajero}&estado=${estado}`)).documentos as Fila[];
    const [cierre] = await suyo();
    expect(cierre).toMatchObject({ efectivo: '25.00', qr: '0.00', en_banco: null, version_fila: 0 });
    expect(cierre.acciones).toEqual(['REVISAR']);
    const check = async ({ id, version_fila }: Fila) =>
      (await s.conta('por-revisar/check', { documentos: [{ tipo: 'CIERRE_CAJA', id, version_fila }] })).body.data;
    expect(await check(cierre)).toEqual({ hechos: [{ tipo: 'CIERRE_CAJA', id: cierre.id }], fallidos: [] });
    expect(await suyo()).toEqual([]);
    expect(await suyo('REVISADO')).toMatchObject([
      { id: cierre.id, revisado: { por: expect.any(String) }, acciones: [] },
    ]);

    const anulado = await s.caja(
      `cobros/${cobro.id}/anular`,
      { motivo: 'Se arrepintió', version_fila: cobro.version_fila },
      cajero,
    );
    expect(anulado.body.data.estado).toBe('ANULADO');
    const [otraVez] = await suyo();
    expect(otraVez).toMatchObject({ id: cierre.id, version_fila: 1, acciones: ['REVISAR'] });
    expect((await check(cierre)).fallidos).toHaveLength(1);
    expect((await check(otraVez)).hechos).toHaveLength(1);
  });

  it('un cierre que no cuadra dice por cuánto y por qué, y no pasa entre varios', async () => {
    const cajero = await crearUsuario(s.e, ['CAJERO']);
    expect((await anticipo('30.00', cajero)).status).toBe(201);
    expect((await cerrar(cajero, '25.00')).status).toBe(201);
    const [cierre] = (await s.leer(`por-revisar?tipo=CIERRE_CAJA&persona=${cajero}`)).documentos;
    expect(cierre).toMatchObject({ diferencia: '-5.00', motivo: 'Prueba' });
    const { id, version_fila } = cierre;
    const { data } = (await s.conta('por-revisar/check', { documentos: [{ tipo: 'CIERRE_CAJA', id, version_fila }] }))
      .body;
    expect(data).toMatchObject({ hechos: [], fallidos: [{ id, code: 'CIERRE_CON_DIFERENCIA' }] });
    // Los demás documentos no tienen diferencia que mostrar.
    const [cobro] = (await s.leer(`por-revisar?tipo=COBRO&persona=${cajero}`)).documentos;
    expect(cobro).toMatchObject({ diferencia: null, motivo: null });
    // Solo, sí.
    const solo = await s.e.llamar(
      'post',
      `cierres-caja/${id}/revisar`,
      { posteriores: 0 },
      { usuario: s.contador, clave: clave() },
    );
    expect(solo.status).toBeLessThan(300);
  });
});

it('una matrícula se revisa desde la misma bandeja', async () => {
  const c = await crearCursos('cobro_cierre');
  try {
    const curso = await c.curso();
    const { id_inscripcion } = await c.matricular(curso, c.alumnos[0]);
    const { id } = await c.dc(id_inscripcion);
    const [documento] = (await c.leer('por-revisar')).documentos;
    expect(documento).toMatchObject({ tipo: 'MATRICULA', id, importe: '400.00', efectivo: '400.00' });
    const { version_fila } = documento;
    const check = async (tipo: string) =>
      (await c.conta('por-revisar/check', { documentos: [{ tipo, id, version_fila }] })).body.data;
    expect((await check('CLASE')).fallidos).toMatchObject([{ code: 'REFERENCIA_INEXISTENTE' }]);
    expect((await check('MATRICULA')).hechos).toEqual([{ tipo: 'MATRICULA', id }]);
    expect((await c.leer('por-revisar?estado=REVISADO')).documentos).toMatchObject([
      { tipo: 'MATRICULA', id, estado: 'CONFIRMADA', revisado: { por: expect.any(String) } },
    ]);
    await c.cuadra();
  } finally {
    await c.e.cerrar();
  }
});
