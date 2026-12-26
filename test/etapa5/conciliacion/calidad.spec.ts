import { leerArchivo } from '../../../src/modules/contabilidad/conciliacion/extracto/celdas';
import { reconocer } from '../../../src/modules/contabilidad/conciliacion/extracto/formato';
import { interpretar } from '../../../src/modules/contabilidad/conciliacion/extracto/lectura';
import { conciliar } from '../../../src/modules/contabilidad/conciliacion/motor/motor';
import { LineaBanco } from '../../../src/modules/contabilidad/conciliacion/motor/tipos';
import { FORMATOS } from './formatos';
import { crearMundo, entradaDe, Mundo } from './mundo';

/**
 * Mide el emparejamiento con extractos inventados de principio a fin: se escribe el archivo como lo
 * haría cada banco, se lee sin ayuda y se compara con lo que de verdad pagó cada movimiento.
 */
const SEMILLAS = Array.from({ length: 30 }, (_, i) => i + 1);
const COBROS = 160;

interface Medida {
  parejas: number;
  propuestas: number;
  acertadas: number;
  seguras: number;
  segurasFalsas: string[];
}

/** Grupos reales: los cobros unidos por el mismo dinero. */
function gruposReales(mundo: Mundo): Set<string> {
  const porItem = new Map<string, number[]>();
  mundo.movimientos.forEach((m, i) => m.paga.forEach((id) => porItem.set(id, [...(porItem.get(id) ?? []), i])));
  const suma = (lista: number[]) => lista.reduce((a, b) => a + b, 0);
  const grupos = new Set<string>();
  mundo.movimientos.forEach((m, i) => {
    if (!m.paga.length) return;
    const lineas = [...new Set(m.paga.flatMap((id) => porItem.get(id) ?? [i]))].sort((a, b) => a - b);
    const libro = [...new Set(lineas.flatMap((l) => mundo.movimientos[l].paga))].sort();
    const enBanco = suma(lineas.map((l) => mundo.movimientos[l].importe));
    // Si pagó de menos no hay pareja que proponer: es un aviso.
    if (enBanco === suma(libro.map((id) => mundo.libro[Number(id) - 1].importe)))
      grupos.add(`${lineas.join()}/${libro.join()}`);
  });
  return grupos;
}

function medir(mundo: Mundo, banco: LineaBanco[]): Medida {
  const reales = gruposReales(mundo);
  const { propuestas } = conciliar(entradaDe(mundo, banco));
  const clave = (p: { banco: string[]; libro: string[] }) =>
    `${p.banco
      .map(Number)
      .sort((a, b) => a - b)
      .join()}/${[...p.libro].sort().join()}`;
  const parejas = propuestas.filter((p) => p.banco.length);
  const seguras = parejas.filter((p) => p.nivel === 'SEGURO');
  return {
    parejas: reales.size,
    propuestas: parejas.length,
    acertadas: parejas.filter((p) => reales.has(clave(p))).length,
    seguras: seguras.length,
    segurasFalsas: seguras.filter((p) => !reales.has(clave(p))).map((p) => `${clave(p)} ${p.razones.join('; ')}`),
  };
}

describe('Conciliación — calidad con extractos inventados', () => {
  const total = { parejas: 0, propuestas: 0, acertadas: 0, seguras: 0 };

  it.each(FORMATOS)('$nombre', (formato) => {
    const suma = { parejas: 0, propuestas: 0, acertadas: 0, seguras: 0 };
    const falsas: string[] = [];
    for (const semilla of SEMILLAS) {
      const mundo = crearMundo(semilla * 7 + FORMATOS.indexOf(formato) * 1000, COBROS);
      const { filas } = leerArchivo(formato.escribir(mundo.movimientos));
      const reconocido = reconocer(filas);
      const lectura = interpretar(filas, reconocido.formato);
      // La lectura tiene que ser exacta: mismo orden, fecha, importe y referencia.
      expect(lectura.errores).toEqual([]);
      const leidos = [...lectura.movimientos];
      if (!formato.conSaldo) expect(reconocido.dudas).toContain('SIN_SALDO');
      else expect(reconocido).toMatchObject({ verificado: 1, dudas: [] });
      expect(leidos.map((m) => [m.fecha, m.importe, m.referencia, m.detalle])).toEqual(
        mundo.movimientos.map((m) => [m.fecha, m.importe, m.referencia, m.detalle]),
      );
      const medida = medir(
        mundo,
        leidos.map((m, i) => ({ ...m, id: String(i) })),
      );
      for (const campo of ['parejas', 'propuestas', 'acertadas', 'seguras'] as const) suma[campo] += medida[campo];
      falsas.push(...medida.segurasFalsas.map((f) => `semilla ${semilla}: ${f}`));
    }
    if (process.env.MEDIR) console.log(formato.nombre, suma, falsas);
    for (const campo of ['parejas', 'propuestas', 'acertadas', 'seguras'] as const) total[campo] += suma[campo];
    expect(falsas).toEqual([]);
    expect(suma.acertadas / suma.parejas).toBeGreaterThan(0.85);
  });

  it('en conjunto: ningún «seguro» falso y la mayoría de las parejas propuestas', () => {
    if (process.env.MEDIR) console.log('TOTAL', total);
    expect(total.parejas).toBeGreaterThan(20_000);
    expect(total.acertadas / total.parejas).toBeGreaterThan(0.88);
    expect(total.seguras / total.parejas).toBeGreaterThan(0.4);
  });
});
