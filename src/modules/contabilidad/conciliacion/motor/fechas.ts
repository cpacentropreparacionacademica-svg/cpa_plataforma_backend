const DIA = 86_400_000;
const numero = (fecha: string) => Date.parse(`${fecha}T00:00:00Z`) / DIA;

/** Distancias entre fechas, también en días hábiles: lo del sábado llega al banco el lunes. */
export class Calendario {
  private readonly leidas = new Map<string, { dia: number; habil: number }>();
  private readonly feriados: number[];

  constructor(feriados: Iterable<string>) {
    this.feriados = [...feriados]
      .map(numero)
      .filter((dia) => !this.esFinDeSemana(dia))
      .sort((a, b) => a - b);
  }

  /** 1970-01-01 fue jueves. */
  private esFinDeSemana(dia: number): boolean {
    return [2, 3].includes(((dia % 7) + 7) % 7);
  }

  private leer(fecha: string) {
    let leida = this.leidas.get(fecha);
    if (!leida) {
      const dia = numero(fecha);
      const semanas = Math.floor((dia + 3) / 7);
      const enSemana = Math.min(5, ((((dia + 3) % 7) + 7) % 7) + 1);
      const feriados = this.feriados.filter((feriado) => feriado <= dia).length;
      leida = { dia, habil: semanas * 5 + enSemana - feriados };
      this.leidas.set(fecha, leida);
    }
    return leida;
  }

  dias = (a: string, b: string): number => Math.abs(this.leer(a).dia - this.leer(b).dia);
  habiles = (a: string, b: string): number => Math.abs(this.leer(a).habil - this.leer(b).habil);
  numero = (fecha: string): number => this.leer(fecha).dia;

  /**
   * Hasta qué día puede asentar el banco un pago de esa fecha: la ventana de la cuenta y, si termina en fin
   * de semana o feriado sin haber pasado un día hábil, el primero que venga.
   */
  ultimoDia(fecha: string, ventana: number): string {
    const enTexto = (dia: number) => new Date(dia * DIA).toISOString().slice(0, 10);
    let dia = this.numero(fecha) + ventana;
    while (this.habiles(fecha, enTexto(dia)) < 1) dia += 1;
    return enTexto(dia);
  }

  /** «El mismo día», «un día hábil después»: del libro al banco. */
  enPalabras(libro: string, banco: string): string {
    const dias = this.leer(banco).dia - this.leer(libro).dia;
    if (dias === 0) return 'El mismo día';
    const sentido = dias > 0 ? 'después' : 'antes';
    const n = Math.abs(dias);
    const texto = n === 1 ? `Un día ${sentido}` : `${n} días ${sentido}`;
    return n > 1 && this.habiles(libro, banco) <= 1 ? `${texto}, con fin de semana o feriado en medio` : texto;
  }
}
