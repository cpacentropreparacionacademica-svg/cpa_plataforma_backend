import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { cuadrarAlumno } from '../dominio/cuadre';
import { cubrir } from './cobertura';

const [FECHA, MINUTOS] = ['2027-03-02', [45, 60, 90, 95, 120]];

/** Con semilla: si falla, falla siempre igual. */
function azar(semilla: number) {
  let n = semilla;
  return (minimo: number, maximo: number) => {
    n = (n * 1103515245 + 12345) % 2147483648;
    return minimo + Math.floor((n / 2147483648) * (maximo - minimo + 1));
  };
}

const clase = (minutos: number, precio: number, corresponde: number, pagado: number, libres: number) => ({
  ...{ id_cita: '1', fecha: FECHA, minutos, precio: aImporte(precio), corresponde: aImporte(corresponde) },
  ...{ pagado: aImporte(pagado), paquetes: libres ? [{ id: '1', libres, vence: null }] : [] },
});
/** Se cierra tal cual: los minutos prometidos, lo pagado como saldo y nada más. */
const cerrar = (minutos: number, precio: number, corresponde: number, tomados: number, pagado: number) =>
  cuadrarAlumno(
    { id: '1', falta: false, minutos_paquete: tomados, saldo_a_favor: aImporte(pagado) },
    {
      ...{ idEstudiante: '1', precio, precioSiFalta: precio, descuento: precio - corresponde, porAutorizar: 0 },
      ...{ descuentoMotivo: null, descuentoPor: null },
    },
    minutos,
    0,
  );

describe('Lo que caja promete cubierto se puede cerrar', () => {
  it('con cualquier precio, rebaja, duración, anticipo y horas', () => {
    const entero = azar(2027);
    const casos = { TODA: 0, PARTE: 0, NO: 0 };
    for (let i = 0; i < 5000; i += 1) {
      const minutos = MINUTOS[entero(0, MINUTOS.length - 1)];
      const precio = entero(500, 20000);
      const corresponde = entero(0, 1) ? precio : entero(1, precio);
      const pagado = entero(0, 2) ? entero(0, corresponde) : 0;
      const libres = entero(0, 2) ? entero(0, minutos * 2) : 0;
      const antes = cubrir(clase(minutos, precio, corresponde, pagado, libres), [], new Map());
      casos[antes.cubierta] += 1;
      const falta = aCentavos(antes.por_pagar);
      // Lo que falta pagar se paga en caja, y con eso queda cubierta.
      const total = pagado + falta;
      const despues = cubrir(clase(minutos, precio, corresponde, total, libres), [], new Map());
      expect([i, despues.por_pagar]).toEqual([i, '0.00']);
      const linea = cerrar(minutos, precio, corresponde, despues.cubierta_minutos, total);
      expect(aCentavos(linea.valor_paquete) + total).toBe(corresponde);
    }
    expect(Math.min(...Object.values(casos))).toBeGreaterThan(200);
  });
});
