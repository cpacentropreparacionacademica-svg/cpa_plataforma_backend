import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { RegistroAuditoriaService } from '../auditoria/registro-auditoria.service';
import { ErrorNegocio } from '../errors/error-negocio';
import { textoBuscado } from '../repositories/busqueda-persona';
import { exigirFecha } from '../utils/fecha-negocio.util';
import { sinTildes } from '../utils/sql.util';
import { leerPaginacion } from '../utils/payload-columnas.util';
import { AlcancePersona, AlcanceTutor, exigirAlcance } from './alcance-tutor';

type Fila = Record<string, unknown>;

/**
 * Un recurso visto desde su dueño. `pertenece` es la única regla de propiedad y se aplica
 * siempre: en listas, conteos, búsqueda, detalle, exportación y antes de escribir. En ella,
 * `$1` es el dueño de la sesión: su ficha de tutor o, si el recurso lo dice, la persona.
 */
export interface RecursoPropio {
  /** Cómo se nombra en los mensajes: «la clase». */
  nombre: string;
  tabla: string;
  desde: string;
  llave: string;
  pertenece: string;
  /** De quién es: `$1` en `pertenece`. Sin decirlo, de la ficha de tutor. */
  titular?: keyof AlcanceTutor;
  /** Lo único que sale. Un dato que no esté aquí no llega al tutor. */
  columnas: Record<string, string>;
  /** Parámetros de consulta aceptados. `$?` es el valor recibido. */
  filtros: Record<string, { sql: string; tipo: 'fecha' | 'entero' | 'texto' }>;
  busqueda?: string;
  orden: string;
}

const PAGINACION = ['page', 'limit', 'offset'];
const MAXIMO_EXPORTAR = 5000;

@Injectable()
export class RecursoPropioService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly auditoria: RegistroAuditoriaService,
  ) {}

  async listar(recurso: RecursoPropio, alcance: AlcancePersona, query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const { where, valores } = this.condiciones(recurso, alcance, query);
    const [[{ total }], filas] = (await Promise.all([
      this.dataSource.query(`SELECT COUNT(*)::int AS total FROM ${recurso.desde} WHERE ${where}`, valores),
      this.dataSource.query(
        `SELECT ${this.columnas(recurso)} FROM ${recurso.desde} WHERE ${where}
          ORDER BY ${recurso.orden}, ${recurso.llave} LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Array<{ total: number }>, Fila[]];
    return { success: true, message: 'Consulta realizada.', data: filas, total, limit, offset };
  }

  async contar(recurso: RecursoPropio, alcance: AlcancePersona, query: Record<string, unknown> = {}): Promise<number> {
    const { where, valores } = this.condiciones(recurso, alcance, query);
    const [{ total }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM ${recurso.desde} WHERE ${where}`,
      valores,
    )) as Array<{ total: number }>;
    return total;
  }

  /** Lo ajeno y lo inexistente responden igual: 404. */
  async obtener(
    recurso: RecursoPropio,
    alcance: AlcancePersona,
    id: string,
    db: Pick<EntityManager, 'query'> = this.dataSource,
  ): Promise<Fila> {
    const titular = titularDe(recurso, alcance);
    const [fila] = /^[1-9]\d{0,17}$/.test(id)
      ? ((await db.query(
          `SELECT ${this.columnas(recurso)} FROM ${recurso.desde}
            WHERE (${recurso.pertenece}) AND ${recurso.llave} = $2`,
          [titular, id],
        )) as Fila[])
      : [];
    if (fila) return fila;
    throw new ErrorNegocio(HttpStatus.NOT_FOUND, `No se encontró ${recurso.nombre}.`, { code: 'NO_ENCONTRADO' });
  }

  /**
   * Antes de escribir: bloquea el registro y comprueba la propiedad con la fila ya bloqueada,
   * así un cambio de tutor simultáneo no se cuela entre la comprobación y la escritura.
   */
  async exigirParaEscribir(
    manager: EntityManager,
    recurso: RecursoPropio,
    alcance: AlcancePersona,
    id: string,
  ): Promise<Fila> {
    await this.obtener(recurso, alcance, id, manager);
    await manager.query(
      `SELECT 1 FROM ${recurso.tabla} WHERE ${recurso.llave.split('.').pop()} = $1 FOR NO KEY UPDATE`,
      [id],
    );
    return this.obtener(recurso, alcance, id, manager);
  }

  async exportarCsv(recurso: RecursoPropio, alcance: AlcancePersona, query: Record<string, unknown>): Promise<string> {
    const { where, valores } = this.condiciones(recurso, alcance, query);
    const filas = (await this.dataSource.query(
      `SELECT ${this.columnas(recurso)} FROM ${recurso.desde} WHERE ${where}
        ORDER BY ${recurso.orden}, ${recurso.llave} LIMIT ${MAXIMO_EXPORTAR + 1}`,
      valores,
    )) as Fila[];
    if (filas.length > MAXIMO_EXPORTAR) {
      throw new ErrorNegocio(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `Son más de ${MAXIMO_EXPORTAR} registros. Elige un rango de fechas más corto.`,
        { code: 'DEMASIADOS_REGISTROS' },
      );
    }
    await this.auditoria.evento('EXPORTAR', recurso.tabla, null, { filas: filas.length });
    const campos = Object.keys(recurso.columnas);
    return `\uFEFF${[campos, ...filas.map((fila) => campos.map((campo) => fila[campo]))]
      .map((celdas) => celdas.map(celdaCsv).join(';'))
      .join('\r\n')}\r\n`;
  }

  private columnas(recurso: RecursoPropio): string {
    return Object.entries(recurso.columnas)
      .map(([alias, sql]) => `${sql} AS ${alias}`)
      .join(', ');
  }

  private condiciones(recurso: RecursoPropio, alcance: AlcancePersona, query: Record<string, unknown>) {
    const valores: unknown[] = [titularDe(recurso, alcance)];
    const partes = [`(${recurso.pertenece})`];
    for (const [nombre, valor] of Object.entries(query)) {
      if (PAGINACION.includes(nombre)) continue;
      const filtro = Object.prototype.hasOwnProperty.call(recurso.filtros, nombre) ? recurso.filtros[nombre] : null;
      const esBusqueda = nombre === 'search' && recurso.busqueda;
      // Un filtro ignorado en silencio haría creer que la lista responde a lo pedido.
      if ((!filtro && !esBusqueda) || typeof valor !== 'string') throw this.filtroInvalido(nombre);
      if (valor.trim() === '') continue;
      if (filtro) {
        valores.push(this.leerFiltro(nombre, filtro.tipo, valor.trim()));
        partes.push(`(${filtro.sql.replaceAll('$?', `$${valores.length}`)})`);
      } else {
        valores.push(textoBuscado(valor));
        partes.push(`strpos(${sinTildes(recurso.busqueda as string)}, ${sinTildes(`$${valores.length}`)}) > 0`);
      }
    }
    return { where: partes.join(' AND '), valores };
  }

  private leerFiltro(nombre: string, tipo: 'fecha' | 'entero' | 'texto', valor: string): string {
    if (tipo === 'fecha') return exigirFecha(valor, nombre);
    if (tipo === 'entero' && !/^\d{1,18}$/.test(valor)) throw this.filtroInvalido(nombre);
    return valor.slice(0, 80);
  }

  private filtroInvalido(nombre: string): ErrorNegocio {
    return new ErrorNegocio(HttpStatus.BAD_REQUEST, `El filtro ${nombre.slice(0, 40)} no es válido aquí.`, {
      code: 'PARAMETRO_INVALIDO',
      field: nombre.slice(0, 40),
    });
  }
}

/** Sin dueño conocido no hay consulta: una lista vacía por error parecería una respuesta. */
function titularDe(recurso: RecursoPropio, alcance: AlcancePersona): string {
  const titular = (exigirAlcance(alcance) as Partial<AlcanceTutor>)[recurso.titular ?? 'idTutor'];
  if (titular) return titular;
  throw new ForbiddenException('No se pudo comprobar de quién son estos datos.');
}

/** Un texto que empieza como fórmula se ejecutaría al abrir el archivo en Excel. */
export function celdaCsv(valor: unknown): string {
  if (valor === null || valor === undefined) return '';
  const texto = Array.isArray(valor) ? valor.join(', ') : String(valor);
  const seguro = typeof valor !== 'number' && /^[=+\-@\t\r]/.test(texto) && !/^-?\d+(\.\d+)?$/.test(texto);
  return `"${(seguro ? `'${texto}` : texto).replaceAll('"', '""')}"`;
}
