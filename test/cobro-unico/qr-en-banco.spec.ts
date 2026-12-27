import type { Fila } from '../etapa1/entorno';
import { LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { fijarHoy } from '../etapa5/comun';
import { crearCuentaBancaria, csv, QR, subir } from '../etapa5/conciliacion/comun';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const MARTES = '2027-03-02';
const AUSENTE = [409, 'QR_NO_ESTA_EN_EL_BANCO'];

/** Un QR que no está en el extracto de su día no entra a los libros por ninguna ruta. */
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

  /** El extracto de esos días, con un pago que no es ninguno de los de la prueba y los que se digan. */
  const conExtracto = async (dias: string[], ...referencias: string[]) => {
    fijarHoy('2027-03-05T10:00:00-04:00');
    cuenta ||= await crearCuentaBancaria(s.e, s.contador, [QR]);
    const filas = dias.map((dia, i): [string, string, string, number] => [dia, `900${i}`, 'OTRO ABONO', 1]);
    referencias.forEach((referencia) => filas.push([dias[dias.length - 1], referencia, 'ABONO QR', 105]));
    await subir(s.e, cuenta, csv(filas), s.contador);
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

    await conExtracto([LUNES], '7300');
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

  it('un pago repartido entre dos días pudo llegar en cualquiera: falta si hay extracto de los dos', async () => {
    const lunes = await s.dictar([{ id: s.a, qr: '105.00', referencia_qr: 'QR-DOS', qr_total: '210.00' }], HORAS[0]);
    await s.dictar([{ id: s.b, qr: '105.00', referencia_qr: 'QR-DOS' }], { ...HORAS[0], fecha: MARTES });
    await conExtracto([LUNES]);
    expect(await s.leer(`declaraciones/${lunes.id}`)).toMatchObject({ en_banco: null });
    await conExtracto([MARTES]);
    const vista = await s.leer(`declaraciones/${lunes.id}`);
    expect(vista.en_banco).toBe(false);
    expect(error(await s.confirmar(vista))).toEqual(AUSENTE);
  });
});
