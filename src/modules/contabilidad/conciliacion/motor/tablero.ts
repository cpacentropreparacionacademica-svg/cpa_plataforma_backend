import { claveDe } from './avisos';
import { Propuesta } from './tipos';

type Base = Omit<Propuesta, 'clave' | 'alternativas' | 'empate'> & Partial<Pick<Propuesta, 'alternativas' | 'empate'>>;
export type Lado = 'b' | 'l';

/** Lo que ya se propuso: cada movimiento, del banco (`b`) o del libro (`l`), está en una sola propuesta. */
export class Tablero {
  readonly propuestas: Propuesta[] = [];
  private readonly dueno = new Map<string, Propuesta>();

  libre = (lado: Lado, { id }: { id: string }): boolean => !this.dueno.has(lado + id);
  esSeguro = (lado: Lado, { id }: { id: string }): boolean => this.dueno.get(lado + id)?.nivel === 'SEGURO';
  de = (lado: Lado, { id }: { id: string }): Propuesta | undefined => this.dueno.get(lado + id);

  proponer(base: Base): void {
    const clave = claveDe(...[...base.banco].sort(), '/', ...[...base.libro].sort());
    const propuesta: Propuesta = { empate: false, alternativas: [], ...base, clave };
    for (const id of base.banco) this.dueno.set(`b${id}`, propuesta);
    for (const id of base.libro) this.dueno.set(`l${id}`, propuesta);
    this.propuestas.push(propuesta);
  }
}
