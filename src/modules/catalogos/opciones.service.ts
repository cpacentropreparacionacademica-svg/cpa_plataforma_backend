import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { RESOURCES } from '../resource-registry';
import { etiquetaOpcion } from './opciones-etiquetas';
import {
  OPCIONES_DEL_SISTEMA,
  ReglaDeFecha,
  ReglaOpciones,
  REGLAS_DE_FECHA,
  REGLAS_POR_TABLA,
} from './opciones-reglas';

export interface CampoConOpciones {
  obligatorio: boolean;
  opciones: Array<{ valor: string; etiqueta: string }>;
}

export interface OpcionesRecurso {
  campos: Record<string, CampoConOpciones>;
  reglas: ReglaOpciones[];
  reglas_de_fecha: ReglaDeFecha[];
}

interface ColumnaConOpciones {
  tabla: string;
  columna: string;
  obligatorio: boolean;
  definicion: string | null;
  enumerados: string[] | null;
}

/** `CHECK ((x = ANY (ARRAY['A'::text, 'B'::text])))` → `['A', 'B']`. */
export function valoresDelCheck(definicion: string): string[] | null {
  const lista = /= ANY \(+ARRAY\[(.*?)\]/s.exec(definicion)?.[1];
  if (!lista) return null;
  return [...lista.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1].replace(/''/g, "'"));
}

/**
 * Opciones válidas de cada campo, leídas de las restricciones y enumerados de la base.
 * Es la única fuente: si una migración añade un valor, aparece aquí sin tocar código.
 */
@Injectable()
export class OpcionesService {
  private cache?: Promise<Record<string, OpcionesRecurso>>;

  constructor(private readonly dataSource: DataSource) {}

  async listar(recurso?: string): Promise<Record<string, OpcionesRecurso>> {
    // El esquema solo cambia al desplegar; un fallo no se guarda.
    this.cache ??= this.cargar().catch((error) => {
      this.cache = undefined;
      throw error;
    });
    const todas = await this.cache;
    if (!recurso) return todas;
    if (!Object.prototype.hasOwnProperty.call(todas, recurso)) {
      throw new ErrorNegocio(HttpStatus.NOT_FOUND, `No existe el recurso «${recurso.slice(0, 80)}».`, {
        code: 'NO_ENCONTRADO',
        field: 'recurso',
      });
    }
    return { [recurso]: todas[recurso] };
  }

  private async cargar(): Promise<Record<string, OpcionesRecurso>> {
    const tablas = [...new Set(RESOURCES.map((recurso) => `${recurso.schema}.${recurso.tableName}`))];
    const columnas = (await this.dataSource.query(
      `SELECT format('%s.%s', n.nspname, c.relname) AS tabla, a.attname AS columna,
              a.attnotnull AS obligatorio, pg_get_constraintdef(k.oid) AS definicion,
              CASE WHEN t.typtype = 'e' THEN ARRAY(
                SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) END AS enumerados
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         JOIN pg_type t ON t.oid = a.atttypid
         LEFT JOIN pg_constraint k ON k.conrelid = c.oid AND k.contype = 'c' AND k.conkey = ARRAY[a.attnum]
        WHERE format('%s.%s', n.nspname, c.relname) = ANY($1::text[])
          AND (t.typtype = 'e' OR k.oid IS NOT NULL)
        ORDER BY 1, a.attnum`,
      [tablas],
    )) as ColumnaConOpciones[];

    const porTabla = new Map<string, OpcionesRecurso>(
      tablas.map((tabla) => [
        tabla,
        { campos: {}, reglas: REGLAS_POR_TABLA[tabla] ?? [], reglas_de_fecha: REGLAS_DE_FECHA[tabla] ?? [] },
      ]),
    );
    for (const columna of columnas) {
      const valores = columna.enumerados ?? valoresDelCheck(columna.definicion ?? '');
      if (valores) this.agregar(porTabla.get(columna.tabla) as OpcionesRecurso, columna, valores);
    }
    for (const [tabla, opciones] of porTabla) this.agregarDependientes(tabla, opciones, columnas);

    return Object.fromEntries(
      RESOURCES.map((recurso) => [
        `${recurso.routeModule}/${recurso.routePath}`,
        porTabla.get(`${recurso.schema}.${recurso.tableName}`) as OpcionesRecurso,
      ]),
    );
  }

  private agregar(destino: OpcionesRecurso, columna: ColumnaConOpciones, valores: string[]): void {
    const reservados = OPCIONES_DEL_SISTEMA[`${columna.tabla}.${columna.columna}`] ?? [];
    const previas = destino.campos[columna.columna]?.opciones.map((opcion) => opcion.valor);
    // Con dos restricciones sobre la misma columna solo valen los valores comunes.
    const validos = valores.filter((valor) => !reservados.includes(valor) && (!previas || previas.includes(valor)));
    if (validos.length === 0 && reservados.length > 0) return;
    destino.campos[columna.columna] = {
      obligatorio: columna.obligatorio,
      opciones: validos.map((valor) => ({ valor, etiqueta: etiquetaOpcion(valor) })),
    };
  }

  /** Campos cuya lista depende de otro (por ejemplo sub_tipo): se publica la unión. */
  private agregarDependientes(tabla: string, destino: OpcionesRecurso, columnas: ColumnaConOpciones[]): void {
    for (const regla of destino.reglas) {
      for (const [campo, valores] of Object.entries(regla.opciones ?? {})) {
        const actual = destino.campos[campo] ?? { obligatorio: campo === 'sub_tipo', opciones: [] };
        const conocida = columnas.find((columna) => columna.tabla === tabla && columna.columna === campo);
        if (conocida) actual.obligatorio = conocida.obligatorio;
        for (const valor of valores) {
          if (!actual.opciones.some((opcion) => opcion.valor === valor)) {
            actual.opciones.push({ valor, etiqueta: etiquetaOpcion(valor) });
          }
        }
        destino.campos[campo] = actual;
      }
    }
  }
}
