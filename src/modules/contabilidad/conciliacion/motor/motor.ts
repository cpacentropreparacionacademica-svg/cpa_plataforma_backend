import { avisoDeGrupo, buscarAvisos } from './avisos';
import { sugerirAsiento } from './conceptos';
import { contradichos } from './contradicciones';
import { proponerDevueltos } from './devueltos';
import { Calendario } from './fechas';
import { Nombres } from './nombres';
import { bolivianos, explicarNombre, Par, Pares } from './pares';
import { fechasCercanas, Grupo, Referencias } from './referencias';
import { Sumas } from './sumas';
import { Tablero } from './tablero';
import { Aviso, Entrada, ItemLibro, Resultado } from './tipos';

const MAX_ALTERNATIVAS = 5;
/** Con la misma referencia se acepta más distancia, pero entonces lo mira una persona. */
const DIAS_CON_REFERENCIA = 45;

const ids = (lista: Array<{ id: string }>) => lista.map(({ id }) => id);

/**
 * Empareja el extracto con el libro. Mismas entradas, mismo resultado: son reglas que se pueden leer.
 *
 * «Seguro» pide monto exacto, una prueba que identifique el pago y que nada más pueda ocupar su
 * lugar. Todo lo demás es, como mucho, «probable». Lo aprendido y las combinaciones nunca son seguros.
 */
export function conciliar(entrada: Entrada): Resultado {
  return new Motor(entrada).resolver();
}

class Motor {
  private readonly calendario: Calendario;
  private readonly referencias: Referencias;
  private readonly nombres: Nombres;
  private readonly tablero = new Tablero();
  /** Su referencia aparece con otro monto: algo no está bien y no puede ser seguro. */
  private readonly enDuda = new Set<string>();
  private readonly porAvisar: Grupo[] = [];

  constructor(private readonly entrada: Entrada) {
    this.calendario = new Calendario(entrada.feriados);
    const vivos = this.compensarLibro();
    this.referencias = new Referencias({ ...entrada, libro: vivos });
    this.nombres = new Nombres(entrada.alias, entrada.pagadores, entrada.banco);
  }

  resolver(): Resultado {
    const { banco, libro, conceptos } = this.entrada;
    this.porReferencia();
    const pares = new Pares(
      this.calendario,
      this.referencias,
      this.nombres,
      this.entrada.ventana,
      banco.filter((linea) => this.tablero.libre('b', linea)),
      libro.filter((item) => this.tablero.libre('l', item)),
    );
    const todos = [...pares.deLinea.values()].flat().sort(porPuntaje);
    for (const par of todos) if (this.esSeguro(par, pares)) this.proponerPar(par, pares, 'SEGURO');
    const conPrueba = (par: Par) => Boolean(par.referencia || (par.nombre && par.nombre.fuerza !== 'DEBIL'));
    for (const par of todos.filter(conPrueba)) this.proponerPar(par, pares, 'PROBABLE');
    new Sumas(this.entrada, this.tablero, this.calendario, this.nombres).buscar(pares);
    this.soloPorMonto(todos, pares);
    proponerDevueltos(libro, this.tablero);

    const lineas = banco.filter((linea) => this.tablero.libre('b', linea));
    const asientos = lineas.flatMap((linea) => sugerirAsiento(linea, conceptos) ?? []);
    const contar = (mapa: Map<string, Par[]>, id: string) => mapa.get(id)?.length ?? 0;
    return {
      propuestas: this.tablero.propuestas,
      asientos,
      sin_pareja: {
        banco: lineas.map(({ id }) => ({ id, candidatos: contar(pares.deLinea, id) })),
        libro: libro
          .filter((item) => item.clase === 'ASIENTO' && this.tablero.libre('l', item))
          .map(({ id }) => ({ id, candidatos: contar(pares.deItem, id) })),
      },
      avisos: this.avisos(),
    };
  }

  /** Un asiento anulado y su reverso, o un traspaso entre cuentas del mismo banco: el banco nunca los verá. */
  private compensarLibro(): ItemLibro[] {
    const porDocumento = new Map<string, ItemLibro[]>();
    for (const item of this.entrada.libro) {
      if (item.clase !== 'ASIENTO') continue;
      porDocumento.set(item.id_documento, [...(porDocumento.get(item.id_documento) ?? []), item]);
    }
    const suma = (items: ItemLibro[]) => items.reduce((total, { importe }) => total + importe, 0);
    const anular = (items: ItemLibro[], razon: string) => {
      if (items.length < 2 || suma(items) !== 0 || !items.every((item) => this.tablero.libre('l', item))) return;
      this.tablero.proponer({
        nivel: 'SEGURO',
        puntaje: 100,
        tipo: 'ANULADO_EN_LIBRO',
        banco: [],
        libro: ids(items),
        razones: [razon],
      });
    };
    for (const items of porDocumento.values()) {
      anular(items, 'Es un traspaso entre cuentas de este mismo banco: no cambia su saldo');
      const original = items[0].revierte && porDocumento.get(items[0].revierte);
      if (original) anular([...original, ...items], 'Un asiento y el que lo anula: juntos suman cero');
    }
    return this.entrada.libro.filter((item) => this.tablero.libre('l', item));
  }

  private porReferencia(): void {
    const { banco: lineas, ventana } = this.entrada;
    const grupos = this.referencias.grupos();
    const cuadran = grupos.filter(({ cuadra }) => cuadra);
    const dudosos = contradichos(lineas, cuadran, this.nombres, this.referencias, this.calendario, ventana);
    for (const grupo of grupos) {
      const { banco, libro } = grupo;
      if (!grupo.cuadra) {
        for (const id of ids(banco)) this.enDuda.add(`b${id}`);
        for (const id of ids(libro)) this.enDuda.add(`l${id}`);
        if (grupo.fiable) this.porAvisar.push(grupo);
        continue;
      }
      if (!fechasCercanas(grupo, this.calendario, DIAS_CON_REFERENCIA)) continue;
      // Varias líneas y varios cobros con el mismo número: el banco lo reutiliza. Se miran de a uno.
      if (banco.length > 1 && libro.length > 1) continue;
      const declarado = libro.some(({ clase }) => clase === 'DECLARACION');
      // Mezcla de cobros confirmados y por confirmar: primero hay que confirmar los que faltan.
      const repetida = libro.some((item) => this.referencias.yaUsadas(item).length);
      const cerca = fechasCercanas(grupo, this.calendario, ventana);
      const dudoso = dudosos.has(grupo);
      const seguro = !declarado && !repetida && !dudoso && cerca && grupo.fiable && banco.length === 1;
      this.tablero.proponer({
        nivel: seguro ? 'SEGURO' : 'PROBABLE',
        puntaje: seguro ? 100 : 80,
        tipo: declarado ? 'POR_CONFIRMAR' : 'PAREJA',
        banco: ids(banco),
        libro: ids(libro),
        razones: [
          ...this.razonesDeGrupo(grupo),
          ...(repetida ? ['Esa referencia ya se usó en otro cobro conciliado'] : []),
          ...(dudoso ? ['Otro dato no coincide: puede ser una referencia mal copiada'] : []),
        ],
      });
    }
  }

  private razonesDeGrupo({ banco, libro }: Grupo): string[] {
    const total = bolivianos(banco.reduce((suma, { importe }) => suma + importe, 0));
    const cuantos =
      banco.length === 1 && libro.length === 1
        ? `Mismo monto: ${total}`
        : `${contar(banco.length, 'movimiento')} del banco y ${libro.length} de CPA suman ${total}`;
    const nombre =
      banco.length === 1
        ? this.nombres.coincidencia(
            banco[0].id,
            libro.flatMap((i) => i.personas),
          )
        : null;
    return [
      'La referencia es la misma',
      cuantos,
      this.calendario.enPalabras(libro[0].fecha, banco[0].fecha),
      ...explicarNombre(nombre),
    ];
  }

  /**
   * Sin la referencia completa hacen falta dos pruebas: que termine igual y que el detalle nombre a la
   * persona. El nombre solo no alcanza: puede ser otro pago suyo que nadie registró.
   */
  private esSeguro(par: Par, pares: Pares): boolean {
    const { linea, item, nombre } = par;
    if (item.clase !== 'ASIENTO' || par.referencia !== 'PARCIAL') return false;
    if (!nombre?.alias || nombre.fuerza === 'DEBIL') return false;
    if (this.enDuda.has(`b${linea.id}`) || this.enDuda.has(`l${item.id}`)) return false;
    if (this.referencias.yaUsadas(item).length) return false;
    const otros = [...(pares.deLinea.get(linea.id) ?? []), ...(pares.deItem.get(item.id) ?? [])];
    return !otros.some((otro) => otro !== par && (otro.referencia || (otro.nombre && otro.nombre.fuerza !== 'DEBIL')));
  }

  private proponerPar(par: Par, pares: Pares, nivel: 'SEGURO' | 'PROBABLE'): void {
    const { linea, item } = par;
    if (!this.tablero.libre('b', linea) || !this.tablero.libre('l', item)) return;
    const iguales = nivel === 'SEGURO' ? [] : this.iguales(par, pares);
    this.tablero.proponer({
      nivel,
      puntaje: par.puntaje,
      tipo: item.clase === 'DECLARACION' ? 'POR_CONFIRMAR' : 'PAREJA',
      banco: [linea.id],
      libro: [item.id],
      razones: [...pares.explicar(par), ...(iguales.length ? ['Hay más de una opción igual de buena: elige tú'] : [])],
      empate: iguales.length > 0,
      alternativas: iguales
        .slice(0, MAX_ALTERNATIVAS)
        .map((otro) => ({ banco: [otro.linea.id], libro: [otro.item.id], razones: pares.explicar(otro) })),
    });
  }

  /** Otras parejas igual de buenas. Deja de buscar cuando ya son demasiadas para elegir. */
  private iguales(par: Par, pares: Pares): Par[] {
    const otros: Par[] = [];
    for (const lista of [pares.deLinea.get(par.linea.id) ?? [], pares.deItem.get(par.item.id) ?? []]) {
      for (const otro of lista) {
        if (otro === par || otro.puntaje < par.puntaje) continue;
        if (this.tablero.esSeguro('b', otro.linea) || this.tablero.esSeguro('l', otro.item)) continue;
        if (otros.push(otro) > MAX_ALTERNATIVAS) return otros;
      }
    }
    return otros;
  }

  /** Solo coinciden monto y fecha. Con muchas opciones no se propone ninguna: sería adivinar. */
  private soloPorMonto(todos: Par[], pares: Pares): void {
    for (const par of todos) {
      if (par.conflicto || !this.tablero.libre('b', par.linea) || !this.tablero.libre('l', par.item)) continue;
      const nombradas = this.nombres.nombradas(par.linea.id);
      if (nombradas.size && !par.item.personas.some((persona) => nombradas.has(persona))) continue;
      if (this.iguales(par, pares).length <= MAX_ALTERNATIVAS) this.proponerPar(par, pares, 'PROBABLE');
    }
  }

  private avisos(): Aviso[] {
    const explicado = ({ banco, libro }: Grupo) => {
      const suyas = new Set([
        ...banco.map((b) => this.tablero.de('b', b)),
        ...libro.map((l) => this.tablero.de('l', l)),
      ]);
      return suyas.size === 1 && !suyas.has(undefined);
    };
    const deGrupos = this.porAvisar.filter((grupo) => !explicado(grupo));
    const yaAvisados = new Set(deGrupos.flatMap(({ libro }) => ids(libro)));
    const delLibro = new Set(this.tablero.propuestas.flatMap(({ libro }) => libro));
    const delBanco = new Set(this.tablero.propuestas.flatMap(({ banco }) => banco));
    const otros = buscarAvisos(
      this.entrada,
      this.calendario,
      this.referencias,
      new Set([...delLibro, ...yaAvisados]),
      delBanco,
    );
    const vistos = new Set<string>();
    return [...deGrupos.map(avisoDeGrupo), ...otros].filter(({ clave }) => !vistos.has(clave) && vistos.add(clave));
  }
}

const contar = (n: number, nombre: string) => `${n} ${nombre}${n === 1 ? '' : 's'}`;
const porPuntaje = (a: Par, b: Par) =>
  b.puntaje - a.puntaje ||
  a.dias - b.dias ||
  a.linea.id.localeCompare(b.linea.id) ||
  a.item.id.localeCompare(b.item.id);
