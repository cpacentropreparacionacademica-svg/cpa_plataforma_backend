import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const motivo = 'De prueba';
let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_para_cobrar');
});
afterEach(async () => {
  try {
    await s.cuadra();
  } finally {
    await s.e.cerrar();
  }
});

const ficha = (id = s.a) => s.verCaja(`cobrar/alumnos/${id}`);
const coordina = () => ({ usuario: s.coordinacion, clave: clave() });
const anticipo = (importe: string) => ({
  ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe, es_otra: true },
});

describe('Lo cobrado que espera el check', () => {
  it('se sigue viendo si la clase se cancela o el alumno sale de ella', async () => {
    const [una, otra] = [await s.crear({ fecha: '2027-03-08' }), await s.crear({ fecha: '2027-03-09' })];
    const de = ({ id_cita }: Fila) => ({ tipo: 'CLASE', id_cita, importe: '105.00' });
    const cobro = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [de(una), de(otra)], efectivo: '210.00' },
    });
    const visto = (importe: string) => [{ id: cobro.id, numero: cobro.numero, fecha: cobro.fecha, importe }];
    // En sus clases ya se ve pagado: aquí no se repite.
    expect((await ficha()).cobrado_por_revisar).toEqual([]);
    const cuerpo = { version: 1, motivo: 'AVISO_ALUMNO' };
    const { operacion } = await s.e.ok('post', `agenda/citas/${una.id_cita}/cancelar`, cuerpo, coordina());
    expect((await ficha()).cobrado_por_revisar).toEqual(visto('105.00'));
    const cambio = { version: 1, cambios: { alumnos: [s.b] } };
    await s.e.ok('patch', `agenda/citas/${otra.id_cita}`, cambio, coordina());
    expect((await ficha()).cobrado_por_revisar).toEqual(visto('210.00'));
    await s.e.ok('post', `agenda/operaciones/${operacion.id}/deshacer`, undefined, coordina());
    expect((await ficha()).cobrado_por_revisar).toEqual(visto('105.00'));
    // Con el check ya es saldo a favor.
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await ficha()).toMatchObject({ cobrado_por_revisar: [], saldo_a_favor: { disponible: '105.00' } });
  });

  it('también un anticipo suelto y lo que quedó a favor; anulado, no', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const uno = await s.cobrarOk(anticipo('30.00'));
    const renglones = [{ tipo: 'DEUDA', id_partida, importe: '105.00' }];
    await s.cobrarOk({ id_estudiante: s.a, renglones, efectivo: '120.00', queda_a_favor: '15.00' });
    const importes = async () => (await ficha()).cobrado_por_revisar.map(({ importe }: Fila) => importe);
    expect(await importes()).toEqual(['30.00', '15.00']);
    const anular = { motivo, version_fila: uno.version_fila };
    expect((await s.caja(`cobros/${uno.id}/anular`, anular)).status).toBe(200);
    expect(await importes()).toEqual(['15.00']);
  });
});

describe('Un alumno dado de baja', () => {
  const baja = (id = s.a) =>
    s.e.sql(`UPDATE persona.persona_estudiante SET estado_registro = false WHERE id_persona = $1`, [id]);
  const buscar = async (id = s.a) => {
    const [{ codigo }] = await s.e.sql(
      `SELECT codigo_estudiante AS codigo FROM persona.persona_estudiante WHERE id_persona = $1`,
      [id],
    );
    const hallados = await s.verCaja(`cobrar/alumnos?buscar=${encodeURIComponent(codigo)}`);
    return hallados.find((alumno: Fila) => alumno.id === id);
  };

  it('que debe sigue en caja, paga su deuda y no se le vende nada más', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    await baja();
    expect(await buscar()).toMatchObject({ activo: false, debe: '105.00' });
    expect((await ficha()).alumno).toMatchObject({ id: s.a, activo: false });
    const deuda = { tipo: 'DEUDA', id_partida, importe: '105.00' };
    for (const nuevo of [
      { tipo: 'ANTICIPO', importe: '5.00' },
      { tipo: 'PAQUETE', id_paquete: await s.paquete(1, 5) },
    ]) {
      const cuerpo = { id_estudiante: s.a, renglones: [deuda, nuevo], efectivo: '110.00' };
      expect(error(await s.cobrar(cuerpo))).toEqual([422, 'ALUMNO_DE_BAJA']);
      expect(error(await s.previa(cuerpo))).toEqual([422, 'ALUMNO_DE_BAJA']);
    }
    const solo = { id_estudiante: s.a, renglones: [deuda] };
    const demas = await s.cobrar({ ...solo, efectivo: '110.00', queda_a_favor: '5.00' });
    expect(error(demas)).toEqual([422, 'ALUMNO_DE_BAJA']);
    const cobro = await s.cobrarOk({ ...solo, efectivo: '105.00' });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    // Ya no debe nada: sale de caja.
    expect(await buscar()).toBeUndefined();
    const ya = await s.e.llamar('get', `caja/cobrar/alumnos/${s.a}`, undefined, { usuario: s.cajero });
    expect(ya.status).toBe(404);
  });

  it('con saldo a favor lo usa para lo que debe, y el resto se le devuelve', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const { id } = await s.cobrarOk(anticipo('130.00'));
    expect((await s.revisar(id)).status).toBe(200);
    await baja();
    const renglones = [{ tipo: 'DEUDA', id_partida, importe: '105.00' }];
    const cobro = await s.cobrarOk({ id_estudiante: s.a, renglones, saldo_a_favor: '105.00' });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await buscar()).toMatchObject({ activo: false, debe: '0.00', a_favor: '25.00' });
    const devolver = { importe: '25.00', motivo, es_otra: true, fuera_de_caja: 'Lo entregó dirección' };
    expect((await s.conta(`deudas/${s.a}/devoluciones`, devolver)).status).toBe(201);
    expect(await buscar()).toBeUndefined();
  });

  it('sin nada pendiente no aparece ni se le cobra', async () => {
    await baja(s.b);
    expect(await buscar(s.b)).toBeUndefined();
    expect((await s.cobrar({ ...anticipo('5.00'), id_estudiante: s.b })).status).toBe(404);
  });
});

it('el mismo comprobante con ceros, espacios o minúsculas es un solo pago', async () => {
  const producto = await s.producto(9);
  const cobrar = (referencia_qr: string, qr_total?: string) =>
    s.cobrar({
      renglones: [{ tipo: 'PRODUCTO', id_bien: producto, cantidad: '1' }],
      qr: '12.00',
      referencia_qr,
      qr_total,
    });
  expect((await cobrar('00-48 213a', '24.00')).status).toBe(201);
  expect((await cobrar('48213A')).status).toBe(201);
  expect(error(await cobrar('00048213A'))).toEqual([409, 'REFERENCIA_QR_REPETIDA']);
  // Dentro no es a la izquierda: es otro.
  expect((await cobrar('408213A')).status).toBe(201);
  expect(error(await cobrar('000-00'))).toEqual([400, 'DATO_INVALIDO']);
});
