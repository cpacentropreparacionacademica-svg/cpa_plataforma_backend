import type { Response } from 'supertest';
import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { REGLAS } from '../cobro-unico/reglas';
import { abrirVentanilla, Ventanilla } from '../cobro-unico/ventanilla';

jest.setTimeout(300000);
const LUNES = '2027-03-08';
let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('raros_cargo');
  await s.reloj(`${LUNES}T08:00:00`);
});
afterEach(async () => {
  try {
    const mal: Fila = await descuadres(s.e);
    for (const [regla, consulta] of Object.entries(REGLAS)) {
      const filas = await s.e.sql(consulta);
      if (filas.length) mal[regla] = filas;
    }
    expect(mal).toEqual({});
  } finally {
    await s.e.cerrar();
  }
});

const hacer = async (id: string, accion: string, cuerpo: Fila = {}): Promise<Response> => {
  const [{ version }] = await s.e.sql(
    `SELECT version_registro AS version FROM servicios_educativos.cita WHERE id_cita = $1`,
    [id],
  );
  return s.e.llamar(
    'post',
    `agenda/citas/${id}/${accion}`,
    { version, ...cuerpo },
    { usuario: s.coordinacion, clave: clave() },
  );
};
const crear = async (datos: Fila = {}) => (await s.crear({ fecha: LUNES, ...datos })).id_cita as string;
const pagar = async (alumno: string, cita: string, importe: string, check = true) => {
  const renglones = [{ tipo: 'CLASE', id_cita: cita, importe }];
  const cobro = await s.cobrarOk({ id_estudiante: alumno, renglones, efectivo: importe });
  if (check) expect((await s.revisar(cobro.id)).status).toBe(200);
  return cobro.id as string;
};
const nadieVino = async (id: string) => {
  await s.reloj(`${LUNES}T15:40:00`);
  expect((await hacer(id, 'nadie-vino', { motivo_en_lugar: 'En lugar del tutor' })).status).toBe(200);
};
const cancelar = async (id: string) => {
  const r = await hacer(id, 'cancelar', { motivo: 'AVISO_ALUMNO' });
  expect(r.status).toBe(200);
  return r.body.data.operacion.id as string;
};
const cargos = async (id: string) =>
  Object.fromEntries(
    (await s.declaracion(id)).alumnos.map((a: Fila) => [a.id_estudiante ?? a.id, [a.saldo_a_favor, a.debe]]),
  );
const libre = async (alumno: string) => (await s.verCaja(`cobrar/alumnos/${alumno}`)).saldo_a_favor.disponible;

describe('El cargo sale de lo que ya había pagado por esa clase', () => {
  it('nadie vino: el cargo sale del anticipo, y el resto queda a su favor', async () => {
    const id = await crear({ alumnos: [s.a, s.b] });
    await pagar(s.a, id, '105.00');
    await nadieVino(id);
    // Quien no había pagado, queda debiendo el suyo.
    expect(await cargos(id)).toEqual({ [s.a]: ['52.50', '0.00'], [s.b]: ['0.00', '52.50'] });
    expect((await s.confirmar(await s.declaracion(id))).status).toBe(200);
    expect(await libre(s.a)).toBe('52.50');
  });

  it('cancelación tardía: igual, y deshacerla le devuelve su anticipo', async () => {
    const id = await crear({ alumnos: [s.a] });
    await pagar(s.a, id, '105.00');
    const operacion = await cancelar(id);
    expect(await cargos(id)).toEqual({ [s.a]: ['52.50', '0.00'] });
    await s.e.ok('post', `agenda/operaciones/${operacion}/deshacer`, undefined, { usuario: s.coordinacion });
    const { clases } = await s.verCaja(`cobrar/alumnos/${s.a}`);
    expect(clases.map(({ pagado }: Fila) => pagado)).toEqual(['105.00']);
    await cancelar(id);
    expect((await s.confirmar(await s.declaracion(id))).status).toBe(200);
    expect(await libre(s.a)).toBe('52.50');
  });

  it('si pagó menos que el cargo, debe solo lo que falta', async () => {
    const id = await crear({ alumnos: [s.a] });
    await pagar(s.a, id, '40.00');
    await cancelar(id);
    expect(await cargos(id)).toEqual({ [s.a]: ['40.00', '12.50'] });
    expect((await s.confirmar(await s.declaracion(id))).status).toBe(200);
    expect(await libre(s.a)).toBe('0.00');
  });

  it('nunca toma el dinero de otro cobro', async () => {
    const otra = await crear({ alumnos: [s.a], hora_inicio: '17:00', hora_fin: '18:30' });
    await pagar(s.a, otra, '105.00');
    expect((await hacer(otra, 'cancelar', { motivo: 'ERROR_AGENDA' })).status).toBe(200);
    expect(await libre(s.a)).toBe('105.00');
    const id = await crear({ alumnos: [s.a] });
    await cancelar(id);
    expect(await cargos(id)).toEqual({ [s.a]: ['0.00', '52.50'] });
    expect(await libre(s.a)).toBe('105.00');
  });

  it('sin el check: la falta lo espera; la cancelada queda como deuda', async () => {
    const id = await crear({ alumnos: [s.a] });
    const cobro = await pagar(s.a, id, '105.00', false);
    await nadieVino(id);
    expect(await cargos(id)).toEqual({ [s.a]: ['52.50', '0.00'] });
    expect(error(await s.confirmar(await s.declaracion(id)))).toEqual([409, 'COBRO_POR_REVISAR']);
    expect((await s.revisar(cobro)).status).toBe(200);
    expect((await s.confirmar(await s.declaracion(id))).status).toBe(200);
    expect(await libre(s.a)).toBe('52.50');

    await s.reloj(`${LUNES}T16:00:00`);
    const otra = await crear({ alumnos: [s.b], hora_inicio: '18:00', hora_fin: '19:30' });
    await pagar(s.b, otra, '105.00', false);
    await cancelar(otra);
    expect(await cargos(otra)).toEqual({ [s.b]: ['0.00', '52.50'] });
  });
});
