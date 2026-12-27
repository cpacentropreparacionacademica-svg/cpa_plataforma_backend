import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { fijarHoy } from '../etapa5/comun';
import { crearCuentaBancaria, csv, FilaBanco, QR, subir } from '../etapa5/conciliacion/comun';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const [MARTES, VIERNES] = ['2027-03-02', '2027-03-05'];
const AUSENTE = [409, 'QR_NO_ESTA_EN_EL_BANCO'];

/** Un QR que no llegó al banco no entra a los libros por ninguna ruta. */
describe('El QR que no llegó al banco', () => {
  let s: Ventanilla;
  let cuenta = '';
  beforeEach(async () => {
    s = await abrirVentanilla('cobro_qr_banco');
    cuenta = '';
  });
  afterEach(async () => {
    jest.useRealTimers();
    try {
      await s.cuadra();
    } finally {
      await s.e.cerrar();
    }
  });

  /** Un extracto de esos días, con un pago que no es ninguno de los de la prueba y los que se digan. */
  const conExtracto = async (desde: string, hasta: string, ...referencias: string[]) => {
    fijarHoy('2027-03-31T10:00:00-04:00');
    cuenta ||= await crearCuentaBancaria(s.e, s.contador, [QR]);
    const filas: FilaBanco[] = [[desde, `900${desde.slice(-2)}`, 'OTRO ABONO', 1]];
    referencias.forEach((referencia) => filas.push([hasta, referencia, 'ABONO QR', 105]));
    await subir(s.e, cuenta, csv(filas), s.contador, { desde, hasta });
  };
  const varias = (...declaraciones: Fila[]) =>
    s.conta('declaraciones/confirmar', {
      declaraciones: declaraciones.map(({ id, version_fila }) => ({
        ...{ id, version_fila, efectivo_recibido: '0.00', qr_recibido: '105.00' },
      })),
    });

  it('ni una clase sola, ni entre varias, ni un paquete aparte, ni un cobro directo', async () => {
    const deuda = await s.deber(s.b, HORAS[0]);
    const clase = await s.dictar([{ id: s.b, qr: '105.00', referencia_qr: 'NO-LLEGO-1' }], HORAS[1]);
    const llego = await s.dictar([{ id: s.b, qr: '105.00', referencia_qr: '00-7300' }], HORAS[2]);
    const paquete = await s.soloVender(s.a, { efectivo: '0', qr: '500.00', referencia_qr: 'NO-LLEGO-2' });
    const directo = (referencia_qr: string) =>
      s.conta(`deudas/${s.b}/cobros`, {
        qr: '1.00',
        efectivo: '0',
        referencia_qr,
        fecha: LUNES,
        es_otra: true,
      });

    // Sin extracto de ese día no se sabe: no frena.
    expect(await s.leer(`declaraciones/${clase.id}`)).toMatchObject({ en_banco: null });
    expect(await s.leer(`paquetes/${paquete.id}`)).toMatchObject({ en_banco: null });
    expect((await directo('NO-LLEGO-3')).status).toBe(201);

    await conExtracto(LUNES, '2027-03-08', '7300');
    const vista = await s.leer(`declaraciones/${clase.id}`);
    expect(vista.en_banco).toBe(false);
    expect(vista.acciones).toContain('OBSERVAR');
    expect(vista.acciones).not.toContain('CONFIRMAR');
    expect(await s.leer(`declaraciones/${llego.id}`)).toMatchObject({ en_banco: true });
    const suyo = await s.leer(`paquetes/${paquete.id}`);
    expect(suyo.en_banco).toBe(false);
    expect(suyo.acciones).not.toContain('CONFIRMAR');

    expect(error(await s.confirmar(vista))).toEqual(AUSENTE);
    expect(error(await s.confirmarPaquete(suyo))).toEqual(AUSENTE);
    expect(error(await directo('NO-LLEGO-4'))).toEqual(AUSENTE);
    // Entre varias, todas o ninguna, y dice cuál es.
    const juntas = await varias(llego, vista);
    expect([...error(juntas), juntas.body.error.index]).toEqual([...AUSENTE, 1]);
    expect((await s.leer(`declaraciones/${llego.id}`)).estado).toBe('POR_CONFIRMAR');
    expect((await varias(llego)).status).toBe(200);
    expect((await s.partida(deuda.id_partida)).saldo).toBe('104.00');
  });

  const pagar = (referencia_qr: string, fecha: string) =>
    s.dictar([{ id: s.a, qr: '105.00', referencia_qr }], { ...HORAS[0], fecha });
  const enBanco = async (id: string) => (await s.leer(`declaraciones/${id}`)).en_banco;

  it('se espera al banco los días de la ventana, aunque el extracto cubra el día del pago', async () => {
    const clase = await pagar('VIERNES-1', VIERNES);
    const otra = await s.dictar([{ id: s.b, qr: '105.00', referencia_qr: 'VIERNES-2' }], {
      ...HORAS[1],
      fecha: VIERNES,
    });
    await conExtracto(VIERNES, VIERNES);
    expect(await enBanco(clase.id)).toBeNull();
    // El lunes puede llegar todavía: la ventana de la cuenta es de siete días.
    await conExtracto('2027-03-06', '2027-03-08', 'VIERNES-2');
    expect([await enBanco(clase.id), await enBanco(otra.id)]).toEqual([null, true]);
    await conExtracto('2027-03-09', '2027-03-11');
    expect(await enBanco(clase.id)).toBeNull();
    const pendiente = (await s.leer('por-revisar?tipo=CLASE')).documentos.find(({ id }: Fila) => id === clase.id);
    expect(pendiente.en_banco).toBeNull();
    // Entre los cuatro extractos seguidos, la espera está cubierta.
    await conExtracto('2027-03-12', '2027-03-12');
    const vista = await s.leer(`declaraciones/${clase.id}`);
    expect(vista.en_banco).toBe(false);
    expect(error(await s.confirmar(vista))).toEqual(AUSENTE);
  });

  it('mientras se espera se puede confirmar, y con un hueco entre extractos se sigue esperando', async () => {
    const [clase, hueco] = [await pagar('VIERNES-3', VIERNES), await pagar('VIERNES-4', '2027-03-12')];
    await conExtracto(VIERNES, '2027-03-08');
    expect((await s.confirmar(await s.leer(`declaraciones/${clase.id}`))).status).toBe(200);
    // Falta el extracto del 15 y el 16: pudo llegar justo esos días.
    await conExtracto('2027-03-09', '2027-03-14');
    await conExtracto('2027-03-17', '2027-03-19');
    expect(await enBanco(hueco.id)).toBeNull();
    await conExtracto('2027-03-15', '2027-03-16');
    expect(await enBanco(hueco.id)).toBe(false);
  });

  it('con una ventana corta se espera al menos un día hábil, saltando fin de semana y feriado', async () => {
    cuenta = await crearCuentaBancaria(s.e, s.contador, [QR], { dias_ventana: 1 });
    const lunes = { fecha: '2027-03-08', nombre: 'Feriado de prueba' };
    await s.e.ok('post', 'agenda/feriados', lunes, { usuario: s.administracion, clave: clave() });
    const clase = await pagar('VIERNES-5', VIERNES);
    await conExtracto(VIERNES, '2027-03-08');
    expect(await enBanco(clase.id)).toBeNull();
    await conExtracto('2027-03-09', '2027-03-09');
    expect(await enBanco(clase.id)).toBe(false);
  });

  it('un pago repartido entre dos días se espera desde los dos', async () => {
    const lunes = await s.dictar([{ id: s.a, qr: '105.00', referencia_qr: 'QR-DOS', qr_total: '210.00' }], HORAS[0]);
    await s.dictar([{ id: s.b, qr: '105.00', referencia_qr: 'QR-DOS' }], { ...HORAS[0], fecha: MARTES });
    await conExtracto(LUNES, '2027-03-08');
    expect(await enBanco(lunes.id)).toBeNull();
    await conExtracto('2027-03-09', '2027-03-09');
    const vista = await s.leer(`declaraciones/${lunes.id}`);
    expect(vista.en_banco).toBe(false);
    expect(error(await s.confirmar(vista))).toEqual(AUSENTE);
  });
});
