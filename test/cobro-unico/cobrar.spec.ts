import type { Fila } from '../etapa1/entorno';
import { stockDe } from '../etapa1/datos';
import { crearUsuario } from '../etapa2/personas';
import { clave, LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobrar');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const texto = (n: unknown) => Number(n).toFixed(2);

describe('Un solo cobro para todo', () => {
  it('deuda, clase, anticipo, paquete y productos con efectivo, QR y vuelto: un solo asiento al darle el check', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    // Después de que vence el paquete: sus horas no la cubren.
    const cita = await s.crear({ fecha: '2027-06-08' });
    const [paquete, bien] = [await s.paquete(), await s.producto()];
    const cuerpo = {
      id_estudiante: s.a,
      renglones: [
        { tipo: 'DEUDA', id_partida: deuda.id_partida, importe: '100.00' },
        { tipo: 'CLASE', id_cita: cita.id_cita, importe: '60.00' },
        { tipo: 'ANTICIPO', importe: '40.00' },
        { tipo: 'PAQUETE', id_paquete: paquete },
        { tipo: 'PRODUCTO', id_bien: bien, cantidad: '2' },
      ],
      ...{ efectivo: '400.00', qr: '350.00', referencia_qr: 'QR-UNO', observacion: 'Pagó la mamá' },
    };
    const previa = await s.previa(cuerpo);
    expect(previa.body.data).toMatchObject({ total: '724.00', vuelto: '26.00', faltan: '0.00', por_autorizar: '0.00' });
    // El cajero no ve cuentas.
    expect(previa.body.data).not.toHaveProperty('asiento');
    expect(await s.e.sql(`SELECT 1 FROM contabilidad.cobro_caja`)).toEqual([]);
    const { asiento } = (await s.previa(cuerpo, s.contador)).body.data;
    const suma = (lado: string) => texto(asiento.reduce((t: number, l: Fila) => t + Number(l[lado]), 0));
    expect(suma('debe')).toBe(suma('haber'));

    const asientosAntes = await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`);
    const cobro = await s.cobrarOk(cuerpo);
    expect(cobro).toMatchObject({
      ...{ numero: 'CB-2027-0001', estado: 'POR_REVISAR', total: '724.00', fecha: LUNES },
      pago: { efectivo: '374.00', vuelto: '26.00', qr: '350.00', referencia_qr: 'QR-UNO' },
      saldo: { debe: '5.00', a_favor: '0.00', a_favor_por_revisar: '100.00' },
      acciones: ['CORREGIR', 'ANULAR'],
    });
    // El dinero ya está en su caja; los libros no se movieron.
    expect(await s.enCaja()).toEqual({ efectivo: '374.00', qr: '350.00' });
    expect(await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`)).toEqual(asientosAntes);
    expect(await s.partida(deuda.id_partida)).toEqual({ saldo: '105.00', apartado: '100.00' });
    expect(await stockDe(s.e, Number(bien))).toBe(10);
    await s.cuadra();

    const { status, body } = await s.revisar(cobro.id);
    expect([status, body.data?.estado]).toEqual([200, 'REVISADO']);
    expect(await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`)).toEqual([
      { n: asientosAntes[0].n + 1 },
    ]);
    const lineas = await s.e.sql(
      `SELECT codigo_cuenta AS codigo, debe::numeric(12,2)::text, haber::numeric(12,2)::text FROM contabilidad.v_movimiento_contable
        WHERE id_transaccion = $1 AND (codigo_cuenta LIKE '2.1.07%' OR codigo_cuenta LIKE '1.1.02%')`,
      [body.data.id_asiento],
    );
    expect(lineas.map(({ haber }) => haber).sort()).toEqual(['100.00', '40.00', '60.00']);
    expect(await s.partida(deuda.id_partida)).toEqual({ saldo: '5.00', apartado: '0.00' });
    expect(await stockDe(s.e, Number(bien))).toBe(8);
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('100.00');
    expect(await s.e.sql(`SELECT estado, id_transaccion::text AS asiento FROM contabilidad.paquete_alumno`)).toEqual([
      { estado: 'VIGENTE', asiento: body.data.id_asiento },
    ]);
    expect(await s.enCaja()).toEqual({ efectivo: '374.00', qr: '350.00' });
  });

  it('productos sin alumno; dos ventas iguales seguidas son normales', async () => {
    const bien = await s.producto(5);
    const venta = { renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '2' }], efectivo: '50.00' };
    const primera = await s.cobrarOk(venta);
    expect(primera).toMatchObject({ alumno: null, saldo: null, pago: { efectivo: '24.00', vuelto: '26.00' } });
    await s.cobrarOk(venta);
    // Quedan cinco en libros y cuatro ya se fueron.
    const tercera = await s.cobrar(venta);
    expect(error(tercera)).toEqual([409, 'STOCK_INSUFICIENTE']);
    expect(tercera.body.error).toMatchObject({ disponible: '1', index: 0 });
    const conDeuda = { ...venta, renglones: [...venta.renglones, { tipo: 'ANTICIPO', importe: '5.00' }] };
    expect((await s.cobrar(conDeuda)).body.error).toMatchObject({ code: 'REGLA_NO_CUMPLIDA', field: 'id_estudiante' });
    expect((await s.revisar(primera.id)).status).toBe(200);
    expect(await stockDe(s.e, Number(bien))).toBe(3);
  });

  it('el saldo a favor se aparta al cobrar y no se usa dos veces', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    const anticipo = await s.cobrarOk({
      ...{ id_estudiante: s.b, renglones: [{ tipo: 'ANTICIPO', importe: '80.00' }], efectivo: '80.00' },
    });
    // Un anticipo sin check todavía no se puede gastar.
    const otra = await s.deber(s.b, HORAS[1]);
    const conSaldo = (saldo: string, efectivo = '0.00') => ({
      ...{ id_estudiante: s.b, renglones: [{ tipo: 'DEUDA', id_partida: otra.id_partida, importe: '50.00' }] },
      ...{ efectivo, saldo_a_favor: saldo, es_otra: true },
    });
    expect(error(await s.cobrar(conSaldo('50.00')))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect((await s.revisar(anticipo.id)).status).toBe(200);
    const primero = await s.cobrarOk(conSaldo('50.00'));
    expect((await s.verCaja(`cobrar/alumnos/${s.b}`)).saldo_a_favor).toEqual({
      ...{ total: '80.00', reservado: '50.00', disponible: '30.00' },
    });
    expect(error(await s.cobrar(conSaldo('50.00')))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    // Tampoco por los caminos de antes.
    const viejo = { efectivo: '0.00', saldo_a_favor: '50.00' };
    expect(error(await s.conta(`deudas/${s.b}/cobros`, viejo))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    const devolver = { importe: '31.00', motivo: 'Se lo lleva' };
    expect((await s.conta(`deudas/${s.b}/devoluciones`, devolver)).status).toBe(422);
    expect((await s.revisar(primero.id)).status).toBe(200);
    expect(await s.saldo(`2.1.07.E${s.b}`)).toBe('30.00');
    expect(await s.partida(deuda.id_partida)).toEqual({ saldo: '105.00', apartado: '0.00' });
  });

  it('pagar de más solo con confirmación; el paquete puede quedar debiendo, una deuda no', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    const renglon = { tipo: 'DEUDA', id_partida: deuda.id_partida, importe: '105.00' };
    const base = { id_estudiante: s.a, renglones: [renglon] };
    const conQr = { ...base, qr: '120.00', referencia_qr: 'QR-MAS' };
    const rechazo = await s.cobrar(conQr);
    expect(error(rechazo)).toEqual([422, 'PAGO_NO_CUADRA']);
    expect(rechazo.body.error.sobran).toBe('15.00');
    expect(error(await s.cobrar({ ...conQr, queda_a_favor: '14.99' }))).toEqual([422, 'PAGO_NO_CUADRA']);
    const faltan = await s.cobrar({ ...base, efectivo: '100.00' });
    expect(faltan.body.error).toMatchObject({ code: 'PAGO_NO_CUADRA', faltan: '5.00' });
    expect(error(await s.cobrar({ ...base, efectivo: '100.00', debe: '5.00' }))).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    const cobro = await s.cobrarOk({ ...conQr, queda_a_favor: '15.00' });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('15.00');

    const paquete = await s.paquete();
    const aCredito = { id_estudiante: s.a, renglones: [{ tipo: 'PAQUETE', id_paquete: paquete }], efectivo: '200.00' };
    const vendido = await s.cobrarOk({ ...aCredito, debe: '300.00' });
    expect(vendido.saldo).toMatchObject({ debe: '0.00', debe_por_revisar: '300.00' });
    expect((await s.revisar(vendido.id)).status).toBe(200);
    expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).debe).toBe('300.00');
  });

  it('lo mal escrito dice en qué renglón está', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    const cobrar = async (renglones: Fila[], extra: Fila = {}) => {
      const { status, body } = await s.cobrar({ id_estudiante: s.a, renglones, efectivo: '10.00', ...extra });
      return [status, body.error?.code, body.error?.field, body.error?.index];
    };
    const ok = { tipo: 'ANTICIPO', importe: '10.00' };
    const mia = { tipo: 'DEUDA', id_partida: deuda.id_partida, importe: '10.00' };
    expect(await cobrar([ok, { tipo: 'DEUDA', importe: '10.00' }])).toEqual([400, 'DATO_OBLIGATORIO', 'id_partida', 1]);
    expect(await cobrar([mia, mia])).toEqual([422, 'DUPLICADO', 'id_partida', 1]);
    expect(await cobrar([ok, { ...mia, importe: '105.01' }])).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA', 'importe', 1]);
    expect(await cobrar([{ ...ok, id_bien: '1' }])).toEqual([422, 'REGLA_NO_CUMPLIDA', 'id_bien', 0]);
    // La deuda de otro alumno no se toca.
    const ajena = await s.cobrar({ id_estudiante: s.b, renglones: [mia], efectivo: '10.00' });
    expect(ajena.body.error).toMatchObject({ code: 'REFERENCIA_INEXISTENTE', index: 0 });
    expect((await cobrar([]))[0]).toBe(400);
    expect((await cobrar([{ tipo: 'OTRO' }]))[0]).toBe(400);
    expect((await cobrar([ok], { fecha: '2027-03-02' }))[1]).toBe('FECHA_INVALIDA');
    expect((await cobrar([ok], { efectivo: '-10' }))[0]).toBe(400);
  });
});

describe('Lo cobrado y no revisado no se cobra otra vez', () => {
  it('ni en ventanilla, ni en la cuenta del alumno, ni en su curso', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    const pagar = (importe: string) => ({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'DEUDA', id_partida: deuda.id_partida, importe }] },
      ...{ efectivo: importe, es_otra: true },
    });
    const cobro = await s.cobrarOk(pagar('80.00'));
    const segundo = await s.cobrar(pagar('80.00'));
    expect(error(segundo)).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);
    expect(segundo.body.error).toMatchObject({ saldo: '25.00', por_revisar: '80.00' });

    const alumno = await s.verCaja(`cobrar/alumnos/${s.a}`);
    expect(alumno).toMatchObject({
      debe: '25.00',
      pendientes: [{ total: '105.00', saldo: '25.00', por_revisar: '80.00' }],
    });
    expect(await s.leer(`deudas/${s.a}`)).toMatchObject({
      ...{ saldo: '25.00', saldo_en_libros: '105.00', por_revisar: '80.00' },
      pendientes: [{ saldo: '25.00', por_revisar: '80.00' }],
    });
    expect((await s.leer('deudas')).alumnos).toMatchObject([{ id: s.a, saldo: '25.00', por_revisar: '80.00' }]);

    // La ruta anterior.
    expect(error(await s.conta(`deudas/${s.a}/cobros`, { efectivo: '105.00' }))).toEqual([
      422,
      'PAGO_MAYOR_A_LA_DEUDA',
    ]);
    // Un asiento escrito a mano tampoco se lleva lo apartado.
    const cuentas = await s.e.sql(
      `SELECT (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'CAJA_GENERAL') AS caja,
              (SELECT id_cuenta FROM contabilidad.cuenta_asignacion WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND id_persona_estudiante = $1) AS deuda`,
      [s.a],
    );
    const aMano = await s.conta('transaccion/con-movimientos', {
      transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: LUNES, glosa: 'A mano' },
      movimientos: [
        { id_cuenta: cuentas[0].caja ?? 1, debe: 105, haber: 0 },
        { id_cuenta: cuentas[0].deuda, debe: 0, haber: 105 },
      ],
    });
    // Paga los Bs 25 libres y lo demás queda a su favor.
    expect(aMano.status).toBe(201);
    expect(await s.partida(deuda.id_partida)).toEqual({ saldo: '80.00', apartado: '80.00' });
    expect(await s.leer(`deudas/${s.a}`)).toMatchObject({ saldo_a_favor: { total: '80.00' } });
    // Devolver la clase con un cobro encima dejaría el dinero sin deuda.
    expect((await s.conta(`declaraciones/${deuda.id}/devolver`, { motivo: 'Al azar' })).status).toBe(409);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await s.partida(deuda.id_partida)).toEqual({ saldo: '0.00', apartado: '0.00' });
  });

  it('dos cajeros a la vez por la misma deuda y el último producto: uno solo cobra', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    const bien = await s.producto(1);
    const cuerpo = {
      id_estudiante: s.a,
      renglones: [
        { tipo: 'DEUDA', id_partida: deuda.id_partida, importe: '105.00' },
        { tipo: 'PRODUCTO', id_bien: bien, cantidad: '1' },
      ],
      ...{ efectivo: '117.00', es_otra: true },
    };
    const respuestas = await Promise.all(
      [s.cajero, s.cajero2, s.cajero, s.cajero2].map((quien) => s.cobrar(cuerpo, quien)),
    );
    expect(respuestas.map(({ status }) => status).sort()).toEqual([201, 422, 422, 422]);
    const ventas = await Promise.all(
      [s.cajero, s.cajero2].map((quien) =>
        s.cobrar({ renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '1' }], efectivo: '12.00' }, quien),
      ),
    );
    expect(ventas.map(error)).toEqual([
      [409, 'STOCK_INSUFICIENTE'],
      [409, 'STOCK_INSUFICIENTE'],
    ]);
  });

  it('la venta directa y el conteo de existencias descuentan lo ya vendido', async () => {
    const bien = await s.producto(3);
    await s.cobrarOk({ renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '2' }], efectivo: '24.00' });
    const [{ id_tienda }] = await s.e.sql(`SELECT id_tienda FROM infraestructura.tienda ORDER BY 1 LIMIT 1`);
    const vendedor = await crearUsuario(s.e, ['ENCARGADO_TIENDA']);
    const directa = (cantidad: number) =>
      s.e.llamar(
        'post',
        'contabilidad/venta-producto/registrar',
        {
          ...{ fecha: LUNES, id_tienda: Number(id_tienda), monto_efectivo: 12 * cantidad, monto_qr: 0 },
          items: [{ id_bien: Number(bien), cantidad, precio_unitario: 12 }],
        },
        { usuario: vendedor, clave: clave() },
      );
    expect((await directa(2)).status).toBe(409);
    expect((await directa(1)).status).toBeLessThan(300);
  });

  it('repetir el envío devuelve el mismo cobro; otro igual pide confirmarlo', async () => {
    const cuerpo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '30.00' }], efectivo: '30.00' };
    const llave = clave();
    const juntos = await Promise.all([1, 2, 3].map(() => s.cobrar(cuerpo, s.cajero, llave)));
    const buenos = juntos.filter(({ status }) => status === 201);
    expect(new Set(buenos.map(({ body }) => body.data.id)).size).toBe(1);
    expect((await s.cobrar(cuerpo, s.cajero, llave)).body.data.id).toBe(buenos[0].body.data.id);
    expect(await s.enCaja()).toEqual({ efectivo: '30.00', qr: '0.00' });
    // La misma clave con otro contenido no es el mismo envío.
    expect((await s.cobrar({ ...cuerpo, efectivo: '31.00' }, s.cajero, llave)).status).toBe(409);
    const otro = await s.cobrar(cuerpo);
    expect(error(otro)).toEqual([409, 'YA_EXISTE']);
    expect((await s.cobrar({ ...cuerpo, es_otra: true })).status).toBe(201);
    expect((await s.e.llamar('post', 'caja/cobros', cuerpo, { usuario: s.cajero })).status).toBe(400);
  });
});

describe('Pagar una clase por adelantado', () => {
  it('queda apartado para esa clase: nadie lo gasta en otra cosa y al cerrarla se propone', async () => {
    const cita = await s.crear({ fecha: LUNES, hora_inicio: '17:00', hora_fin: '18:30' });
    const pagar = (importe: string) =>
      s.cobrar({
        ...{ id_estudiante: s.a, renglones: [{ tipo: 'CLASE', id_cita: cita.id_cita, importe }] },
        ...{ efectivo: importe, es_otra: true },
      });
    const { data: cobro } = (await pagar('100.00')).body;
    expect(cobro.renglones[0].concepto).toContain('01/03/2027 17:00');
    expect((await pagar('5.01')).body.error).toMatchObject({ code: 'PAGO_MAYOR_A_LA_CLASE', faltan: '5.00' });
    expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).clases).toMatchObject([
      { id_cita: cita.id_cita, fecha: LUNES, hora: '17:00', precio: '105.00', pagado: '100.00' },
    ]);
    const como = { usuario: s.ana };
    const vista = await s.e.ok('get', `tutor/citas/${cita.id_cita}`, undefined, como);
    expect(vista.alumnos[0]).toMatchObject({ anticipo: '100.00', saldo_a_favor_disponible: '100.00' });
    // Para otra clase no está disponible.
    const otra = await s.crear({ fecha: '2027-03-02' });
    const deOtra = await s.e.ok('get', `tutor/citas/${otra.id_cita}`, undefined, como);
    expect(deOtra.alumnos[0]).toMatchObject({ anticipo: '0.00', saldo_a_favor_disponible: '0.00' });

    await s.reloj(`${LUNES}T17:00:00`);
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, { ...como, clave: clave() });
    await s.reloj(`${LUNES}T18:30:00`);
    const alumnos = [{ id: s.a, falta: false, saldo_a_favor: '100.00', efectivo: '5.00' }];
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/cerrar`, { version: 2, alumnos }, { ...como, clave: clave() });
    const declarada = await s.declaracion(cita.id_cita);
    // Primero el check del dinero.
    const antes = await s.confirmar(declarada);
    expect(error(antes)).toEqual([409, 'COBRO_POR_REVISAR']);
    expect(antes.body.error.cobros).toEqual([cobro.numero]);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('100.00');
    expect(await s.saldo('4.1.01.001')).toBe('0.00');
    expect((await s.confirmar(declarada)).status).toBe(200);
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('0.00');
    expect(await s.saldo('4.1.01.001')).toBe('105.00');
    // Cerrada, ya no se paga por adelantado.
    expect((await pagar('1.00')).body.error.code).toBe('REGLA_NO_CUMPLIDA');
  });

  it('si la clase se cancela, el dinero vuelve a su saldo a favor', async () => {
    const cita = await s.crear({ fecha: '2027-03-05' });
    const cobro = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'CLASE', id_cita: cita.id_cita, importe: '105.00' }] },
      efectivo: '105.00',
    });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    const saldo = async () => (await s.verCaja(`cobrar/alumnos/${s.a}`)).saldo_a_favor;
    expect(await saldo()).toEqual({ total: '105.00', reservado: '105.00', disponible: '0.00' });
    await s.e.ok(
      'post',
      `agenda/citas/${cita.id_cita}/cancelar`,
      { version: 1, motivo: 'AVISO_ALUMNO' },
      { usuario: s.coordinacion, clave: clave() },
    );
    expect(await saldo()).toEqual({ total: '105.00', reservado: '0.00', disponible: '105.00' });
  });
});

describe('Lo que ve un cajero', () => {
  it('busca y ve solo al alumno que atiende; no la contabilidad ni los cobros de otros', async () => {
    await s.deber(s.a, HORAS[0]);
    const [{ nombre, codigo }] = await s.e.sql(
      `SELECT btrim(p.nombres || ' ' || COALESCE(p.apellidos, '')) AS nombre, e.codigo_estudiante AS codigo
         FROM persona.persona p JOIN persona.persona_estudiante e USING (id_persona) WHERE id_persona = $1`,
      [s.a],
    );
    const hallados = await s.verCaja(`cobrar/alumnos?buscar=${encodeURIComponent(nombre.slice(0, 5))}`);
    expect(hallados.length).toBeLessThanOrEqual(20);
    expect(hallados.find(({ id }: Fila) => id === s.a)).toEqual({
      id: s.a,
      nombre,
      codigo,
      activo: true,
      debe: '105.00',
      por_confirmar: '0.00',
      a_favor: '0.00',
    });
    const ver = (ruta: string, usuario = s.cajero) => s.e.llamar('get', ruta, undefined, { usuario });
    expect((await ver('caja/cobrar/alumnos?buscar=a')).status).toBe(400);
    expect((await ver('caja/cobrar/alumnos/999999')).status).toBe(404);
    for (const ruta of [
      'contabilidad/deudas',
      `contabilidad/deudas/${s.a}`,
      'contabilidad/por-revisar',
      'contabilidad/castigos',
    ]) {
      expect([ruta, (await ver(ruta)).status]).toEqual([ruta, 403]);
    }
    const cobro = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '20.00' }], efectivo: '20.00' },
    });
    expect((await ver(`caja/cobros/${cobro.id}`)).status).toBe(200);
    expect((await ver(`caja/cobros/${cobro.id}`, s.cajero2)).status).toBe(404);
    expect((await ver('caja/cobros')).body.data).toMatchObject({
      total: 1,
      totales: { efectivo: '20.00', qr: '0.00' },
    });
    expect((await ver('caja/cobros', s.cajero2)).body.data).toMatchObject({ total: 0, cobros: [] });
    expect((await ver('caja/cobros', s.ana)).status).toBe(403);
    expect((await s.cobrar({ renglones: [] }, s.ana)).status).toBe(403);
    expect(error(await s.conta(`cobros/${cobro.id}/revisar`, { version_fila: 1 }, s.cajero2))[0]).toBe(403);
  });

  it('nadie se cobra a sí mismo si es alumno', async () => {
    await s.e.sql(
      `INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES ($1, 'UNIVERSITARIO', 'Derecho', 2025)`,
      [s.cajero],
    );
    const cuerpo = {
      id_estudiante: String(s.cajero),
      renglones: [{ tipo: 'ANTICIPO', importe: '5.00' }],
      efectivo: '5.00',
    };
    expect(error(await s.cobrar(cuerpo))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    expect((await s.cobrar(cuerpo, s.cajero2)).status).toBe(201);
  });
});
