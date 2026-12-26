import { Presupuesto, Sumando, sumasExactas } from './combinaciones';
import { Calendario } from './fechas';
import { Nombres } from './nombres';
import { bolivianos, explicarNombre, Pares } from './pares';
import { Tablero } from './tablero';
import { Entrada, ItemLibro, LineaBanco } from './tipos';

const BUSQUEDAS = 3_000_000;

/** Pagos que no van uno a uno. Nunca son seguros: que una suma dé exacta puede ser casualidad. */
export class Sumas {
  private readonly presupuesto = new Presupuesto(BUSQUEDAS);

  constructor(
    private readonly entrada: Entrada,
    private readonly tablero: Tablero,
    private readonly calendario: Calendario,
    private readonly nombres: Nombres,
  ) {}

  buscar(pares: Pares): void {
    this.combinar(pares);
    this.sumasDelDia();
  }

  /** Un abono que paga varias clases o hermanos, y varios abonos para un solo cobro. */
  private combinar(pares: Pares): void {
    const { banco, libro, ventana } = this.entrada;
    const lineasDe = new Map<string, LineaBanco[]>();
    for (const linea of banco) {
      if (!this.tablero.libre('b', linea)) continue;
      const personas = this.nombres.nombradas(linea.id);
      for (const persona of personas) lineasDe.set(persona, [...(lineasDe.get(persona) ?? []), linea]);
      if (!personas.size) continue;
      const suyos = pares
        .dePersonas(personas, linea.fecha)
        .filter((i) => i.clase === 'ASIENTO' && this.tablero.libre('l', i));
      this.proponerSuma(linea, suyos, (libres) => ({ banco: [linea.id], libro: libres }), [
        ...explicarNombre(this.nombres.coincidencia(linea.id, [...personas])),
      ]);
    }
    for (const item of libro) {
      if (item.clase !== 'ASIENTO' || !this.tablero.libre('l', item)) continue;
      const suyas = new Set(item.personas.flatMap((persona) => lineasDe.get(persona) ?? []));
      const cerca = [...suyas].filter(
        (b) => this.tablero.libre('b', b) && this.calendario.dias(b.fecha, item.fecha) <= ventana,
      );
      this.proponerSuma(item, cerca, (libres) => ({ banco: libres, libro: [item.id] }), [
        'El detalle nombra a la misma persona',
      ]);
    }
  }

  private proponerSuma(
    objetivo: LineaBanco | ItemLibro,
    candidatos: Array<LineaBanco | ItemLibro>,
    armar: (elegidos: string[]) => { banco: string[]; libro: string[] },
    razones: string[],
  ): void {
    if (candidatos.length < 2 || this.presupuesto.agotado) return;
    const signo = Math.sign(objetivo.importe);
    const sumandos: Sumando[] = candidatos.map(({ id, importe }) => ({ id, importe: importe * signo }));
    const { soluciones, completa } = sumasExactas(sumandos, objetivo.importe * signo, this.presupuesto);
    if (!soluciones.length) return;
    const explicar = (elegidos: string[]) => {
      const partes = candidatos.filter(({ id }) => elegidos.includes(id)).map(({ importe }) => bolivianos(importe));
      return [`${partes.join(' + ')} suman ${bolivianos(objetivo.importe)}`, ...razones];
    };
    const [primera, ...otras] = soluciones;
    const empate = otras.length > 0 || !completa;
    this.tablero.proponer({
      nivel: 'PROBABLE',
      puntaje: empate ? 55 : 72,
      tipo: 'PAREJA',
      ...armar(primera),
      razones: [...explicar(primera), ...(empate ? ['Puede haber otra combinación que sume lo mismo: revísala'] : [])],
      empate,
      alternativas: otras.map((otra) => ({ ...armar(otra), razones: explicar(otra) })),
    });
  }

  /** Algunos bancos abonan en un solo movimiento todos los QR del día. */
  private sumasDelDia(): void {
    const porDia = new Map<string, ItemLibro[]>();
    for (const item of this.entrada.libro) {
      if (!item.qr || item.importe <= 0 || item.clase !== 'ASIENTO' || !this.tablero.libre('l', item)) continue;
      porDia.set(item.fecha, [...(porDia.get(item.fecha) ?? []), item]);
    }
    const porImporte = new Map<number, LineaBanco[]>();
    for (const linea of this.entrada.banco) {
      if (!this.tablero.libre('b', linea) || !this.nombres.esAnonima(linea.id)) continue;
      porImporte.set(linea.importe, [...(porImporte.get(linea.importe) ?? []), linea]);
    }
    for (const [fecha, items] of porDia) {
      if (items.length < 2) continue;
      const total = items.reduce((suma, { importe }) => suma + importe, 0);
      const lineas = (porImporte.get(total) ?? []).filter(
        (b) => this.tablero.libre('b', b) && b.fecha >= fecha && this.calendario.habiles(b.fecha, fecha) <= 3,
      );
      if (lineas.length !== 1) continue;
      this.tablero.proponer({
        nivel: 'PROBABLE',
        puntaje: 65,
        tipo: 'PAREJA',
        banco: [lineas[0].id],
        libro: items.map(({ id }) => id),
        razones: [
          `Los ${items.length} cobros por QR de ese día suman ${bolivianos(total)}`,
          this.calendario.enPalabras(fecha, lineas[0].fecha),
        ],
      });
    }
  }
}
