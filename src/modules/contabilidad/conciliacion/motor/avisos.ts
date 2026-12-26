import { createHash } from 'crypto';
import { normalizarReferencia } from '../texto';
import { Calendario } from './fechas';
import { palabrasDeNombre } from './nombres';
import { bolivianos } from './pares';
import { Grupo, Referencias } from './referencias';
import { Aviso, Entrada, ItemLibro, LineaBanco, TipoAviso } from './tipos';

export const claveDe = (...partes: string[]) =>
  createHash('sha256').update(partes.join('|')).digest('hex').slice(0, 24);
const suma = (lista: Array<{ importe: number }>) => lista.reduce((total, { importe }) => total + importe, 0);
const ids = (lista: Array<{ id: string }>) => lista.map(({ id }) => id).sort();
const dia = (fecha: string) => fecha.split('-').reverse().join('/');

function aviso(tipo: TipoAviso, texto: string, banco: LineaBanco[], libro: ItemLibro[]): Aviso {
  const [b, l] = [ids(banco), ids(libro)];
  return { tipo, clave: `${tipo}:${claveDe(...b, '/', ...l)}`, texto, banco: b, libro: l };
}

/** Misma referencia y distinto monto: qué parece haber pasado. */
export function avisoDeGrupo(grupo: Grupo): Aviso {
  const { banco, libro, referencias } = grupo;
  const ref =
    referencias.length === 1
      ? `La referencia ${referencias[0]}`
      : `Las referencias ${referencias.slice(0, 3).join(', ')}`;
  const [enBanco, enLibro] = [suma(banco), suma(libro)];
  if (libro.length > 1 && enLibro > enBanco && libro.some(({ importe }) => importe === enBanco)) {
    return aviso(
      'REFERENCIA_REPETIDA',
      `${ref} respalda ${libro.length} cobros en CPA por ${bolivianos(enLibro)}, y al banco solo entraron ${bolivianos(enBanco)}.`,
      banco,
      libro,
    );
  }
  if (banco.length > 1 && enBanco > enLibro && banco.some(({ importe }) => importe === enLibro)) {
    return aviso(
      'POSIBLE_DUPLICADO',
      `${ref} aparece ${banco.length} veces en el banco, y en CPA hay un solo cobro de ${bolivianos(enLibro)}.`,
      banco,
      libro,
    );
  }
  return aviso(
    'MONTO_DISTINTO',
    `${ref}: en CPA dice ${bolivianos(enLibro)} y al banco entraron ${bolivianos(enBanco)}.`,
    banco,
    libro,
  );
}

export function buscarAvisos(
  entrada: Entrada,
  calendario: Calendario,
  referencias: Referencias,
  libroResuelto: ReadonlySet<string>,
  bancoResuelto: ReadonlySet<string>,
): Aviso[] {
  const avisos: Aviso[] = [];
  const sinResolver = entrada.libro.filter(({ id }) => !libroResuelto.has(id));
  for (const item of sinResolver) {
    const usadas = referencias.yaUsadas(item);
    if (usadas.length) {
      avisos.push(
        aviso('REFERENCIA_REPETIDA', `La referencia ${usadas[0]} ya se usó en otro cobro conciliado.`, [], [item]),
      );
    } else if (item.importe > 0 && !item.devuelta && (item.qr || item.clase === 'DECLARACION') && entrada.hasta) {
      const espera = calendario.numero(entrada.hasta) - calendario.numero(item.fecha);
      if (espera < entrada.dias_aviso) continue;
      avisos.push(
        aviso(
          'QR_SIN_LLEGAR',
          `El cobro por QR de ${bolivianos(item.importe)} del ${dia(item.fecha)} no aparece en el banco, y hay extracto hasta el ${dia(entrada.hasta)}.`,
          [],
          [item],
        ),
      );
    }
  }
  return [...avisos, ...duplicados(entrada.banco, calendario, bancoResuelto)];
}

/** Dos abonos iguales, del mismo nombre o referencia, con un día o menos entre ellos, y alguno sin explicar. */
function duplicados(banco: LineaBanco[], calendario: Calendario, resueltos: ReadonlySet<string>): Aviso[] {
  const grupos = new Map<string, LineaBanco[]>();
  for (const linea of banco) {
    if (linea.importe <= 0) continue;
    const nombre = [...new Set(palabrasDeNombre(linea))].sort();
    const quien = nombre.length >= 2 ? nombre.join(' ') : normalizarReferencia(linea.referencia);
    if (!quien) continue;
    const clave = `${linea.importe}|${quien}`;
    grupos.set(clave, [...(grupos.get(clave) ?? []), linea]);
  }
  const avisos: Aviso[] = [];
  for (const lineas of grupos.values()) {
    lineas.sort((a, b) => a.fecha.localeCompare(b.fecha));
    for (let i = 1; i < lineas.length; i += 1) {
      const par = [lineas[i - 1], lineas[i]];
      if (calendario.dias(par[0].fecha, par[1].fecha) > 1 || par.every(({ id }) => resueltos.has(id))) continue;
      const [una, otra] = par.map(({ fecha }) => dia(fecha));
      const cuando = una === otra ? ` el ${una}` : `, del ${una} y del ${otra}`;
      avisos.push(
        aviso(
          'POSIBLE_DUPLICADO',
          `Dos abonos iguales de ${bolivianos(par[0].importe)}${cuando}, con el mismo origen. Puede ser un pago hecho dos veces.`,
          par,
          [],
        ),
      );
    }
  }
  return avisos;
}
