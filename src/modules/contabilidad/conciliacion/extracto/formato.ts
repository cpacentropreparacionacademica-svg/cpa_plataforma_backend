import { normalizar } from '../texto';
import { Celda, Matriz } from './celdas';
import { elegirReferencia } from './referencia';
import { Decimal, detectarDecimal, detectarOrden, leerFecha, leerImporte, OrdenFecha } from './valores';

export type Papel = 'fecha' | 'referencia' | 'abono' | 'cargo' | 'importe' | 'tipo' | 'saldo';
export const PAPELES: Papel[] = ['fecha', 'referencia', 'abono', 'cargo', 'importe', 'tipo', 'saldo'];
export type Columnas = Partial<Record<Papel, number>> & { detalle: number[] };

export interface Formato {
  /** Fila de los títulos, desde 0. `-1`: el archivo no trae títulos. */
  fila_titulos: number;
  /** Los títulos ya normalizados: con ellos se reconoce el mismo formato la próxima vez. */
  titulos: string[];
  columnas: Columnas;
  decimal: Decimal;
  orden_fecha: OrdenFecha;
}
export interface Reconocido {
  formato: Formato;
  /** Parte de las filas cuyo saldo corrido confirma las columnas elegidas. `null`: no hay saldo. */
  verificado: number | null;
  dudas: Array<'FECHA' | 'IMPORTES' | 'DECIMAL' | 'ORDEN_FECHA' | 'SIN_SALDO' | 'REFERENCIA'>;
}

const MUESTRA = 400;
const BUSCAR_TITULOS = 80;
const CONFIRMA = 0.9;

/** El orden importa: «Monto crédito» es un abono y «Fecha transacción», una fecha. */
const NOMBRES: Array<[Papel | 'detalle' | 'ninguno', RegExp]> = [
  ['tipo', /^(d c|c d|tipo|tipo (de )?(movimiento|mov|transaccion|operacion)|debito credito|credito debito|signo)$/],
  ['fecha', /\b(fecha|fec|date|dia)\b/],
  ['ninguno', /\b(cuenta|cta|hora|sucursal|agencia|oficina|cajero|usuario|moneda|ciudad|canal)\b/],
  ['saldo', /\b(saldo|balance)\b/],
  ['abono', /\b(abonos?|creditos?|credit|haber|depositos?|ingresos?|entradas?)\b/],
  ['cargo', /\b(cargos?|debitos?|debit|debe|retiros?|egresos?|salidas?)\b/],
  ['importe', /\b(importe|monto|valor|amount)\b/],
  [
    'referencia',
    /\b(referencia|ref|comprobante|documento|doc|transaccion|operacion|codigo|cod|nro|numero|secuencia|voucher|boleta|autorizacion)\b/,
  ],
  [
    'detalle',
    /\b(detalle|descripcion|description|glosa|concepto|motivo|nombre|originante|ordenante|depositante|beneficiario|titular|observacion(es)?|movimiento|nota)\b/,
  ],
];

export const papelDe = (titulo: string) =>
  titulo && titulo.length <= 60 ? NOMBRES.find(([, patron]) => patron.test(titulo))?.[0] : undefined;

const RESUMEN =
  /^(sub ?total(es)?|total(es)?|sumas?|saldo (anterior|inicial|final|actual|al))( (de|del|al|la|el|y|por|dia|diario|fecha|mes|pagina|hoja|periodo|general|parcial|acumulado|movimientos?|debitos?|creditos?|debe|haber|cargos?|abonos?|depositos?|retiros?|bs|\d+))*$/;
/** «Total del día», «Saldo anterior»: una celda que solo dice eso. Aunque traiga fecha e importe, no es un movimiento. */
export const esResumen = (fila: Celda[]): boolean =>
  fila.some((celda) => celda.numero === undefined && celda.texto.length < 80 && RESUMEN.test(normalizar(celda.texto)));

const titulosDe = (fila: Celda[]) => fila.map((celda) => (celda.numero === undefined ? normalizar(celda.texto) : ''));

/** ¿Estas columnas cumplen saldo = saldo anterior + abono − cargo? Prueba los dos órdenes del archivo. */
export function comprobarSaldo(movimientos: Array<{ importe: number; saldo: number }>): number {
  if (movimientos.length < 2) return 0;
  let haciaAbajo = 0;
  let haciaArriba = 0;
  for (let i = 1; i < movimientos.length; i += 1) {
    const [antes, ahora] = [movimientos[i - 1], movimientos[i]];
    if (antes.saldo + ahora.importe === ahora.saldo) haciaAbajo += 1;
    if (ahora.saldo + antes.importe === antes.saldo) haciaArriba += 1;
  }
  return Math.max(haciaAbajo, haciaArriba) / (movimientos.length - 1);
}

/** Importe con signo de una fila según las columnas elegidas. `undefined`: no se entiende. */
export function importeDe(fila: Celda[], columnas: Columnas, decimal: Decimal): number | null | undefined {
  const leer = (papel: Papel) => (columnas[papel] === undefined ? null : leerImporte(fila[columnas[papel]], decimal));
  if (columnas.importe !== undefined) {
    const importe = leer('importe');
    if (importe == null || columnas.tipo === undefined) return importe;
    const tipo = normalizar(fila[columnas.tipo].texto);
    if (/^(d|db|deb.*|cargos?|retiro.*|egreso.*|salida.*|nd|n d)$/.test(tipo)) return -Math.abs(importe);
    if (/^(c|cr|cred.*|h|haber|abonos?|dep.*|ingreso.*|entrada.*|nc|n c)$/.test(tipo)) return Math.abs(importe);
    return undefined;
  }
  const [abono, cargo] = [leer('abono'), leer('cargo')];
  if (abono === undefined || cargo === undefined || (abono && cargo) || (abono ?? 0) < 0) return undefined;
  if (abono === null && cargo === null) return null;
  // Algunos bancos escriben los cargos en negativo y otros no: salen igual.
  return abono || -Math.abs(cargo ?? 0) || 0;
}

export function reconocer(filas: Matriz): Reconocido {
  const filaTitulos = buscarTitulos(filas);
  const titulos = filaTitulos < 0 ? [] : titulosDe(filas[filaTitulos]);
  const ancho = filas[0]?.length ?? 0;
  const orden = (columna: number) => detectarOrden(filas.slice(filaTitulos + 1).map((f) => f[columna].texto));
  const papeles = titulos.map(papelDe);
  const con = (papel: string) => papeles.flatMap((p, columna) => (p === papel ? [columna] : []));

  const cuerpo = filas.slice(filaTitulos + 1);
  const candidatas = con('fecha').length ? con('fecha') : Array.from({ length: ancho }, (_, c) => c);
  const fechas = candidatas.map((columna) => {
    const suyo = orden(columna).orden;
    return cuerpo.filter((f) => leerFecha(f[columna], suyo)).length;
  });
  const fecha = candidatas[fechas.indexOf(Math.max(...fechas))] ?? 0;
  const { orden: ordenFecha, seguro: ordenSeguro } = ancho ? orden(fecha) : { orden: 'DMA' as const, seguro: false };
  const datos = cuerpo.filter((f) => leerFecha(f[fecha], ordenFecha) && !esResumen(f)).slice(0, MUESTRA);

  const numericas = Array.from({ length: ancho }, (_, c) => c).filter((c) => c !== fecha && esNumerica(datos, c));
  const { decimal, seguro: decimalSeguro } = detectarDecimal(
    numericas.flatMap((c) => datos.filter((f) => f[c].numero === undefined).map((f) => f[c].texto)),
  );
  const nombradas: Columnas = { fecha, detalle: [] };
  for (const papel of ['abono', 'cargo', 'importe', 'saldo'] as const) {
    const columna = con(papel).find((c) => numericas.includes(c)) ?? con(papel)[0];
    if (columna !== undefined) nombradas[papel] = columna;
  }
  if (con('tipo').length) nombradas.tipo = con('tipo')[0];
  if (nombradas.abono !== undefined || nombradas.cargo !== undefined) delete nombradas.importe;
  if (nombradas.importe === undefined) delete nombradas.tipo;

  const { columnas, verificado } = confirmarImportes(datos, nombradas, numericas, decimal);
  const referencia = elegirReferencia(datos, titulos, con('referencia'));
  completarTextos(datos, columnas, referencia.posibles, con('detalle'));

  const dudas: Reconocido['dudas'] = [];
  if (referencia.duda) dudas.push('REFERENCIA');
  if (datos.length === 0) dudas.push('FECHA');
  if (!tieneImportes(columnas) || (verificado !== null && verificado < CONFIRMA)) dudas.push('IMPORTES');
  if (verificado === null) dudas.push('SIN_SALDO');
  const cuadraElSaldo = (verificado ?? 0) >= CONFIRMA;
  if (!decimalSeguro && !cuadraElSaldo) dudas.push('DECIMAL');
  if (!ordenSeguro && datos.length > 0) dudas.push('ORDEN_FECHA');
  return {
    formato: { fila_titulos: filaTitulos, titulos, columnas, decimal, orden_fecha: ordenFecha },
    verificado,
    dudas,
  };
}

const tieneImportes = (c: Columnas) => c.importe !== undefined || (c.abono !== undefined && c.cargo !== undefined);

/** La fila con más títulos conocidos que tenga fechas debajo. */
function buscarTitulos(filas: Matriz): number {
  let mejor = { fila: -1, puntos: 2 };
  filas.slice(0, BUSCAR_TITULOS).forEach((fila, i) => {
    const papeles = titulosDe(fila).map(papelDe);
    const distintos = new Set(papeles.filter((papel) => papel && papel !== 'ninguno'));
    if (!distintos.has('fecha') || distintos.size <= mejor.puntos - 1) return;
    const columna = papeles.indexOf('fecha');
    const debajo = filas.slice(i + 1, i + 16).some((f) => leerFecha(f[columna], 'DMA') ?? leerFecha(f[columna], 'MDA'));
    if (debajo) mejor = { fila: i, puntos: distintos.size + 1 };
  });
  return mejor.fila;
}

function esNumerica(datos: Matriz, columna: number): boolean {
  const llenas = datos.filter((fila) => fila[columna].texto);
  if (!llenas.length) return false;
  const leidas = llenas.filter(
    ({ [columna]: c }) => leerImporte(c, '.') !== undefined || leerImporte(c, ',') !== undefined,
  );
  return leidas.length / llenas.length >= 0.9;
}

/** Si el saldo corrido desmiente los títulos (o no hay), busca las columnas con las que sí cuadra. */
function confirmarImportes(datos: Matriz, nombradas: Columnas, numericas: number[], decimal: Decimal) {
  const probar = (columnas: Columnas): number => {
    if (columnas.saldo === undefined || !tieneImportes(columnas)) return 0;
    const movimientos = [];
    for (const fila of datos) {
      const importe = importeDe(fila, columnas, decimal);
      const saldo = leerImporte(fila[columnas.saldo], decimal);
      if (importe && saldo != null) movimientos.push({ importe, saldo });
      else if (importe === undefined) return 0;
    }
    return movimientos.length * 2 < datos.length ? 0 : comprobarSaldo(movimientos);
  };
  let mejor = { columnas: nombradas, verificado: probar(nombradas) };
  if (mejor.verificado >= CONFIRMA) return mejor;
  const base: Columnas = { fecha: nombradas.fecha, detalle: [] };
  // Con más columnas numéricas que estas ya no es un extracto, y las combinaciones se disparan.
  const probables = numericas.slice(0, 8);
  for (const saldo of probables) {
    for (const uno of probables.filter((c) => c !== saldo)) {
      const tipos = [undefined, nombradas.tipo].filter((t, i) => i === 0 || t !== undefined);
      const opciones: Columnas[] = tipos.map((tipo) => ({
        ...base,
        saldo,
        importe: uno,
        ...(tipo === undefined ? {} : { tipo }),
      }));
      for (const otro of probables.filter((c) => c !== saldo && c !== uno))
        opciones.push({ ...base, saldo, abono: uno, cargo: otro });
      for (const columnas of opciones) {
        const verificado = probar(columnas);
        if (verificado > mejor.verificado + 1e-9) mejor = { columnas, verificado };
      }
    }
  }
  if (mejor.verificado >= CONFIRMA) return mejor;
  return { columnas: nombradas, verificado: nombradas.saldo === undefined ? null : probar(nombradas) };
}

function completarTextos(datos: Matriz, columnas: Columnas, referencias: number[], detalles: number[]): void {
  const usadas = new Set(PAPELES.map((papel) => columnas[papel]));
  const ancho = datos[0]?.length ?? 0;
  const libres = Array.from({ length: ancho }, (_, c) => c).filter((c) => !usadas.has(c));
  const distintos = (c: number) => new Set(datos.map((f) => f[c].texto).filter(Boolean)).size;
  const cumplen = (c: number, patron: RegExp) =>
    datos.filter((f) => patron.test(f[c].texto)).length >= Math.max(1, datos.length * 0.5);

  let posibles = referencias.filter((c) => libres.includes(c));
  if (!posibles.length && !detalles.length) posibles = libres.filter((c) => cumplen(c, /^[A-Z]{0,6}[-\s]?\d{4,}$/i));
  if (posibles.length) columnas.referencia = posibles[0];

  const textos = detalles.filter((c) => libres.includes(c) && c !== columnas.referencia && distintos(c) > 0);
  if (textos.length) columnas.detalle = textos.slice(0, 4);
  else {
    const largo = (c: number) => datos.reduce((suma, f) => suma + f[c].texto.length, 0);
    const letras = libres.filter((c) => c !== columnas.referencia && cumplen(c, /[a-z]{3}.*[a-z]/i));
    columnas.detalle = letras.length ? [letras.reduce((a, b) => (largo(b) > largo(a) ? b : a))] : [];
  }
}

/** Busca en este archivo el formato que una persona ya confirmó, aunque las columnas hayan cambiado de lugar. */
export function aplicarGuardado(filas: Matriz, guardado: Formato): Formato | null {
  const elegidas = [...PAPELES.map((papel) => guardado.columnas[papel]), ...guardado.columnas.detalle].filter(
    (c) => c !== undefined,
  );
  if (guardado.fila_titulos < 0) {
    const cabe = elegidas.every((c) => c < (filas[0]?.length ?? 0));
    const fecha = guardado.columnas.fecha ?? 0;
    const conFecha = cabe && filas.slice(0, 5).some((f) => leerFecha(f[fecha], guardado.orden_fecha));
    return conFecha && buscarTitulos(filas) < 0 ? guardado : null;
  }
  for (let i = 0; i < Math.min(filas.length, BUSCAR_TITULOS); i += 1) {
    const titulos = titulosDe(filas[i]);
    const lugar = new Map<number, number>();
    const usados = new Set<number>();
    for (const c of elegidas) {
      const buscado = guardado.titulos[c];
      const donde = buscado ? titulos.findIndex((titulo, j) => !usados.has(j) && titulo === buscado) : c;
      if (donde < 0 || donde >= titulos.length) break;
      usados.add(donde);
      lugar.set(c, donde);
    }
    if (lugar.size !== new Set(elegidas).size) continue;
    const columnas: Columnas = { detalle: guardado.columnas.detalle.map((c) => lugar.get(c) as number) };
    for (const papel of PAPELES) {
      const c = guardado.columnas[papel];
      if (c !== undefined) columnas[papel] = lugar.get(c);
    }
    return { ...guardado, fila_titulos: i, titulos, columnas };
  }
  return null;
}
