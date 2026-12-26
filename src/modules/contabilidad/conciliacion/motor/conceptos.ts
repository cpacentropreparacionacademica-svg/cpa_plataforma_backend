import { palabras } from '../texto';
import { cumplePatron, patronDeConcepto } from './nombres';
import { AsientoSugerido, LineaBanco, ReglaConcepto } from './tipos';

const CLASES: Array<{ clase: string; patron: RegExp; signo: 1 | -1 | 0; nombre: string }> = [
  { clase: 'ITF', patron: /^itf$/, signo: -1, nombre: 'el impuesto a las transacciones (ITF)' },
  { clase: 'COMISION', patron: /^(comision(es)?|mantenimiento|mant)$/, signo: -1, nombre: 'una comisión del banco' },
  { clase: 'INTERES', patron: /^(interes(es)?|rendimiento|capitalizacion)$/, signo: 1, nombre: 'intereses ganados' },
  { clase: 'TRASPASO', patron: /^traspasos?$/, signo: 0, nombre: 'un traspaso entre cuentas' },
];

/** Qué asiento pide un movimiento que solo está en el banco. Primero lo aprendido; después, las palabras. */
export function sugerirAsiento(linea: LineaBanco, reglas: ReglaConcepto[]): AsientoSugerido | null {
  const presentes = new Set(patronDeConcepto(linea.detalle).split(' '));
  const regla = reglas
    .filter(({ patron }) => cumplePatron(patron, presentes))
    .sort((a, b) => b.patron.length - a.patron.length || a.id.localeCompare(b.id))[0];
  const comun = { id_movimiento_banco: linea.id };
  if (regla) {
    const razon = `Antes registraste así lo que dice «${regla.patron}»`;
    return { ...comun, clase: regla.clase, id_cuenta: regla.id_cuenta, id_regla: regla.id, razon };
  }
  const todas = palabras(linea.detalle);
  const clase = CLASES.find(
    (c) => (!c.signo || c.signo === Math.sign(linea.importe)) && todas.some((p) => c.patron.test(p)),
  );
  if (!clase) return null;
  return {
    ...comun,
    clase: clase.clase,
    id_cuenta: null,
    id_regla: null,
    razon: `Por el detalle, parece ${clase.nombre}`,
  };
}
