import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { REGLAS } from './reglas';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const motivo = 'Se arrepintió';
let s: Ventanilla;
let otro: number;
beforeAll(async () => {
  s = await abrirVentanilla('qr_a_favor');
  otro = await crearUsuario(s.e, ['CONTADOR']);
});
afterEach(async () => {
  await s.cuadra();
  for (const [regla, consulta] of Object.entries(REGLAS)) expect([regla, await s.e.sql(consulta)]).toEqual([regla, []]);
});
afterAll(() => s?.e.cerrar());

const qr = (importe: string, referencia_qr: string, qr_total?: string) => ({ qr: importe, referencia_qr, qr_total });
/** El cobro que nació al anular, como lo ve la base. */
const queda = async (numero: string): Promise<Fila> =>
  (
    await s.e.sql(
      `SELECT id_cobro::text AS id, id_estudiante::text AS alumno, estado, qr::text, efectivo::text, id_tienda, fecha::text
         FROM contabilidad.cobro_caja WHERE observacion LIKE '%' || $1`,
      [numero],
    )
  )[0];
const banco = () => s.saldo('1.1.01.02.001').catch(() => null);

it('un producto pagado por QR: queda a su favor, con el check de otro, y de ahí se devuelve en efectivo', async () => {
  const bien = await s.producto(5);
  const renglones = [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '2' }];
  const cobro = await s.cobrarOk({ id_estudiante: s.a, renglones, ...qr('24.00', 'QR-UNO') });
  expect((await s.revisar(cobro.id)).status).toBe(200);
  const antes = await banco();
  const anulado = await s.conta(`cobros/${cobro.id}/anular`, { motivo, qr_a_favor: true });
  expect([anulado.status, anulado.body.data.estado]).toEqual([200, 'ANULADO']);
  expect(anulado.body.data.saldo).toMatchObject({ a_favor: '0.00', a_favor_por_revisar: '24.00' });
  const nuevo = await queda(cobro.numero);
  expect(nuevo).toMatchObject({ alumno: s.a, estado: 'POR_REVISAR', qr: '24.00', efectivo: '0.00', id_tienda: null });
  // Ese comprobante sigue tomado: nadie más lo puede usar.
  const otra = { id_estudiante: s.b, renglones: [{ tipo: 'ANTICIPO', importe: '24.00' }], ...qr('24.00', 'QR-UNO') };
  expect(error(await s.cobrar(otra))[0]).toBe(409);
  expect(error(await s.revisar(nuevo.id))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  expect((await s.revisar(nuevo.id, {}, otro)).status).toBe(200);
  expect(await banco()).toBe(antes);
  const efectivo = await s.enCaja();
  const devuelve = { importe: '24.00', motivo, fuera_de_caja: 'Lo entregó Dirección' };
  expect((await s.conta(`deudas/${s.a}/devoluciones`, devuelve)).status).toBe(201);
  expect(await s.enCaja()).toEqual(efectivo);
});

it('sin el check, lo mismo; el cajero también con lo suyo, y solo vuelve la parte por QR', async () => {
  const cuerpo = {
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '20.00' },
    ...qr('30.00', 'QR-DOS', '100.00'),
  };
  const antes = await s.enCaja();
  const { id, numero, version_fila } = await s.cobrarOk(cuerpo);
  const anulado = await s.caja(`cobros/${id}/anular`, { version_fila, motivo, qr_a_favor: true });
  expect(anulado.status).toBe(200);
  expect(await s.enCaja()).toEqual(antes);
  expect(await queda(numero)).toMatchObject({ qr: '30.00', efectivo: '0.00', estado: 'POR_REVISAR' });
  // De ese pago todavía quedan 70 para otro.
  const resto = { id_estudiante: s.b, renglones: [{ tipo: 'ANTICIPO', importe: '70.00' }], ...qr('70.00', 'QR-DOS') };
  expect((await s.cobrar(resto)).status).toBe(201);
});

it('sin QR o sin alumno no hay qué dejar, y no se anula', async () => {
  const bien = await s.producto(5);
  const enEfectivo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '5.00' }], efectivo: '5.00' };
  const deNadie = { renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '1' }], ...qr('12.00', 'QR-TRES') };
  for (const cuerpo of [enEfectivo, deNadie]) {
    const { id } = await s.cobrarOk(cuerpo);
    const pide = await s.conta(`cobros/${id}/anular`, { motivo, qr_a_favor: true });
    expect([...error(pide), pide.body.error.field]).toEqual([422, 'REGLA_NO_CUMPLIDA', 'qr_a_favor']);
    expect((await s.leer(`cobros/${id}`)).estado).toBe('POR_REVISAR');
  }
});

it('un paquete, con y sin confirmar, y un recibo de deuda', async () => {
  for (const confirma of [false, true]) {
    const cuerpo = { id_estudiante: s.b, id_paquete: await s.paquete(1, 50), ...qr('50.00', `QR-PAQUETE-${confirma}`) };
    const paquete = await s.e.ok('post', 'contabilidad/paquetes', cuerpo, { usuario: s.cajero, clave: clave() });
    if (confirma) expect((await s.confirmarPaquete(paquete as never)).status).toBe(200);
    expect((await s.conta(`paquetes/${paquete.id}/anular`, { motivo, qr_a_favor: true })).status).toBe(200);
    expect(await queda(paquete.numero)).toMatchObject({ alumno: s.b, qr: '50.00' });
  }
  await s.deber(s.a);
  const recibo = await s.conta(`deudas/${s.a}/cobros`, qr('105.00', 'QR-RECIBO'));
  expect(recibo.status).toBe(201);
  const { id, numero } = recibo.body.data;
  expect((await s.conta(`recibos/${id}/anular`, { motivo, qr_a_favor: true })).status).toBe(200);
  expect(await queda(numero)).toMatchObject({ alumno: s.a, qr: '105.00' });
});

// ── Lo que nace de ese QR ───────────────────────────────────────────────────────────────

const anticipo = (importe: string, pago: Fila) => ({
  ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe }], es_otra: true, ...pago },
});
const SEPARACION = [403, 'SEPARACION_DE_FUNCIONES'];

it('es solo ese QR: no se corrige a efectivo, que no entraría a ninguna caja', async () => {
  const { id, numero, version_fila } = await s.cobrarOk(anticipo('50.00', qr('50.00', 'QR-SOLO')));
  const anula = { version_fila, motivo, qr_a_favor: true };
  expect((await s.caja(`cobros/${id}/anular`, anula)).status).toBe(200);
  const nuevo = await queda(numero);
  const corregir = (cuerpo: Fila) => s.caja(`cobros/${nuevo.id}/corregir`, { ...cuerpo, version_fila: 1 });
  for (const pago of [{ efectivo: '500.00' }, { efectivo: '450.00', ...qr('50.00', 'QR-SOLO') }]) {
    const respuesta = await corregir(anticipo('500.00', pago));
    expect([...error(respuesta), respuesta.body.error.field]).toEqual([422, 'SOLO_QR', 'efectivo']);
  }
  // Ni escribiéndolo por debajo.
  await expect(
    s.e.sql(`UPDATE contabilidad.cobro_caja SET version = 2, total = 500, qr = 0, efectivo = 500 WHERE id_cobro = $1`, [
      nuevo.id,
    ]),
  ).rejects.toThrow(/ck_cobro_solo_qr/);
  expect(await s.verCaja(`cobros/${nuevo.id}`)).toMatchObject({ viene_de: numero, version: 1 });
  const bien = await s.producto(5);
  const enOtraCosa = { renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '1' }], ...qr('12.00', 'QR-SOLO') };
  expect((await corregir({ id_estudiante: s.a, ...enOtraCosa })).status).toBe(200);
});

it('no le da el check quien registró, corrigió ni anuló ese pago, aunque se anule varias veces seguidas', async () => {
  const cuarto = await crearUsuario(s.e, ['CONTADOR']);
  const primero = await s.cobrarOk(anticipo('200.00', qr('200.00', 'QR-CADENA')), s.contador2);
  const anula = { motivo, qr_a_favor: true };
  expect((await s.conta(`cobros/${primero.id}/anular`, anula)).status).toBe(200);
  const segundo = await queda(primero.numero);
  expect(error(await s.revisar(segundo.id, {}, s.contador2))).toEqual(SEPARACION);
  expect((await s.leer(`cobros/${segundo.id}`, s.contador2)).acciones).not.toContain('REVISAR');
  const { documentos } = await s.leer('por-revisar?tipo=COBRO', s.contador2);
  expect(documentos.find((uno: Fila) => uno.id === segundo.id).acciones).not.toContain('REVISAR');
  expect((await s.conta(`cobros/${segundo.id}/anular`, anula, otro)).status).toBe(200);
  const [{ numero }] = await s.e.sql(`SELECT numero FROM contabilidad.cobro_caja WHERE id_cobro = $1`, [segundo.id]);
  const tercero = await queda(numero);
  for (const quien of [s.contador, s.contador2, otro]) {
    expect(error(await s.revisar(tercero.id, {}, quien))).toEqual(SEPARACION);
  }
  expect((await s.revisar(tercero.id, {}, cuarto)).status).toBe(200);
});

it('lo mismo con un paquete, con quien corrigió su venta y con una matrícula', async () => {
  const venta = await s.soloVender(s.a, { efectivo: '0', ...qr('500.00', 'QR-VENTA') });
  expect((await s.conta(`paquetes/${venta.id}/anular`, { motivo, qr_a_favor: true })).status).toBe(200);
  const deVenta = await queda(venta.numero);
  const [{ vendedor }] = await s.e.sql(
    `SELECT id_usuario_creador::int AS vendedor FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1`,
    [venta.id],
  );
  expect(error(await s.revisar(deVenta.id, {}, vendedor))).toEqual(SEPARACION);
  const curso = await s.e.ok(
    'post',
    'registros/curso',
    {
      ...{ curso: { nombre: 'Verano', cupo: 5 }, precio: '400', id_tutor: s.tutorBeto },
      ...{ fecha_inicio: '2027-03-01', fecha_fin: '2027-03-31' },
      horario: [{ dia: 'martes', desde: '06:00', hasta: '07:00' }],
    },
    { usuario: s.administracion, clave: clave() },
  );
  const inscribe = { id_curso_version: curso.id_curso_version, id_estudiante: s.b, cobro: qr('400.00', 'QR-CURSO') };
  const quien = { usuario: s.coordinacion, clave: clave() };
  const { id_inscripcion } = await s.e.ok('post', 'registros/matricula', inscribe, quien);
  const [{ id, numero }] = await s.e.sql(
    `SELECT id_declaracion::text AS id, numero FROM contabilidad.declaracion_cobro WHERE id_inscripcion = $1`,
    [id_inscripcion],
  );
  const anulada = await s.conta(`declaraciones/${id}/anular-matricula`, { motivo, qr_a_favor: true });
  expect(anulada.status).toBeLessThan(300);
  const [{ registraron }] = await s.e.sql(
    `SELECT array_agg(id_usuario::int ORDER BY id_usuario) AS registraron FROM contabilidad.cobro_caja_evento WHERE id_cobro = $1`,
    [(await queda(numero)).id],
  );
  expect(registraron).toEqual([s.contador, s.coordinacion].sort((a, b) => a - b));
});

it('la llave de un QR es una sola aunque la versión anterior del servidor la escriba con ceros', async () => {
  const guardar = (referencia: string) =>
    s.e.sql(`INSERT INTO contabilidad.pago_qr (referencia, monto) VALUES ($1, 30) RETURNING referencia`, [referencia]);
  expect(await guardar('000777')).toEqual([{ referencia: '777' }]);
  await s.e.sql(`DELETE FROM contabilidad.pago_qr WHERE referencia = '777'`);
  expect((await s.cobrar(anticipo('30.00', qr('30.00', '777')))).status).toBe(201);
  for (const referencia of ['000777', '00-7 77', '777'])
    await expect(guardar(referencia)).rejects.toThrow(/pago_qr_pkey/);
  // Lo que usa cada documento se guarda con la misma llave.
  await s.e.sql(`UPDATE contabilidad.pago_qr SET monto = 60 WHERE referencia = '777'`);
  await s.e.sql(
    `INSERT INTO contabilidad.pago_qr_parte (referencia, documento, importe) VALUES ('000777', 'CB-2027-9999', 30)`,
  );
  expect(await s.e.sql(`SELECT referencia FROM contabilidad.pago_qr_parte WHERE documento = 'CB-2027-9999'`)).toEqual([
    { referencia: '777' },
  ]);
  await s.e.sql(`DELETE FROM contabilidad.pago_qr_parte WHERE documento = 'CB-2027-9999'`);
});
