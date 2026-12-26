import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { Fila, invalido } from '../gestion/gestion.comun';
import { construirPaginacion, parsePaginacion } from '../reportes/reportes-query.util';
import { conciliarAparte } from './aparte';
import { limpiar } from './texto';
import { aTexto, CuentaBancaria, leerCuenta } from './conciliacion.comun';
import { cargarEntrada } from './fuentes';
import { Entrada, Propuesta, Resultado } from './motor/tipos';

export interface Calculo {
  entrada: Entrada;
  resultado: Resultado;
  seguras: Propuesta[];
  /** Lo que se confirma con un toque: si cambia algo, hay que volver a mirarlo. */
  huella: string;
}

const VISTAS = ['SEGURO', 'PROBABLE', 'SIN_PAREJA_BANCO', 'SIN_PAREJA_LIBRO'] as const;
type Vista = (typeof VISTAS)[number];

/** Lo que el sistema propone. Se calcula en el momento: nada de esto queda guardado hasta confirmarlo. */
@Injectable()
export class PropuestasService {
  constructor(private readonly dataSource: DataSource) {}

  async calcular(manager: EntityManager, cuenta: CuentaBancaria): Promise<Calculo> {
    const entrada = await cargarEntrada(manager, cuenta);
    const resultado = await conciliarAparte(entrada);
    const seguras = resultado.propuestas.filter(({ nivel }) => nivel === 'SEGURO');
    const huella = createHash('sha256')
      .update(
        seguras
          .map(({ clave }) => clave)
          .sort()
          .join('|'),
      )
      .digest('hex');
    return { entrada, resultado, seguras, huella };
  }

  async listar(idCuenta: string, query: Fila) {
    const vista = String(query.vista ?? 'SEGURO').toUpperCase() as Vista;
    if (!VISTAS.includes(vista)) throw invalido('vista', `Elige una de estas vistas: ${VISTAS.join(', ')}.`);
    const paginacion = parsePaginacion(query);
    const { manager } = this.dataSource;
    const cuenta = await leerCuenta(manager, idCuenta);
    const { entrada, resultado, seguras, huella } = await this.calcular(manager, cuenta);
    const probables = resultado.propuestas
      .filter(({ nivel }) => nivel === 'PROBABLE')
      .sort((a, b) => b.puntaje - a.puntaje);
    const pintar = this.pintor(entrada);
    const sugeridos = new Map(resultado.asientos.map(({ id_movimiento_banco: id, ...asiento }) => [id, asiento]));
    const listas: Record<Vista, () => Fila[]> = {
      SEGURO: () => seguras.map(pintar.propuesta),
      PROBABLE: () => probables.map(pintar.propuesta),
      SIN_PAREJA_BANCO: () =>
        resultado.sin_pareja.banco.map(({ id, candidatos }) => ({
          ...pintar.banco(id),
          candidatos,
          asiento_sugerido: sugeridos.get(id) ?? null,
        })),
      SIN_PAREJA_LIBRO: () =>
        resultado.sin_pareja.libro.map(({ id, candidatos }) => ({ ...pintar.libro(id), candidatos })),
    };
    const busca = limpiar(query.buscar, 80).toLowerCase();
    const todas = listas[vista]();
    const filas = busca ? todas.filter((fila) => JSON.stringify(fila).toLowerCase().includes(busca)) : todas;
    return {
      success: true,
      data: {
        huella,
        conteos: {
          seguras: seguras.length,
          probables: probables.length,
          sin_pareja_banco: resultado.sin_pareja.banco.length,
          sin_pareja_libro: resultado.sin_pareja.libro.length,
          avisos: resultado.avisos.length,
        },
        filas: filas.slice(paginacion.offset, paginacion.offset + paginacion.pageSize),
        paginacion: construirPaginacion(paginacion, filas.length),
      },
    };
  }

  async avisos(idCuenta: string) {
    const { manager } = this.dataSource;
    const cuenta = await leerCuenta(manager, idCuenta);
    const { entrada, resultado } = await this.calcular(manager, cuenta);
    const pintar = this.pintor(entrada);
    const vistos = (await manager.query(
      `SELECT v.clave, v.nota, v.en, NULLIF(CONCAT_WS(' ', p.nombres, p.apellidos), '') AS por
         FROM contabilidad.conciliacion_aviso_visto v JOIN persona.persona p ON p.id_persona = v.por WHERE v.id_cuenta_bancaria = $1`,
      [cuenta.id],
    )) as Fila[];
    const data = resultado.avisos.map((aviso) => {
      const { clave: _clave, ...visto } = vistos.find(({ clave }) => clave === aviso.clave) ?? {};
      return {
        ...aviso,
        banco: aviso.banco.map(pintar.banco),
        libro: aviso.libro.map(pintar.libro),
        visto: _clave ? visto : null,
      };
    });
    return { success: true, data: data.sort((a, b) => Number(Boolean(a.visto)) - Number(Boolean(b.visto))) };
  }

  /** Convierte los identificadores del motor en lo que la pantalla muestra. */
  private pintor({ banco, libro, alias }: Entrada) {
    const lineas = new Map(banco.map((linea) => [linea.id, linea]));
    const items = new Map(libro.map((item) => [item.id, item]));
    const nombres = new Map<string, string>();
    for (const { id, rol, nombres: n, apellidos } of alias) {
      if (rol !== 'padre o tutor del alumno') nombres.set(id, `${n} ${apellidos}`.trim());
    }
    const pintarBanco = (id: string): Fila => {
      const linea = lineas.get(id);
      return { ...linea, importe: aTexto(linea?.importe ?? 0) };
    };
    const pintarLibro = (id: string): Fila => {
      const item = items.get(id);
      if (!item) return { id };
      return {
        id,
        clase: item.clase,
        id_transaccion: item.clase === 'ASIENTO' ? item.id_documento : null,
        numero: item.numero,
        fecha: item.fecha,
        importe: aTexto(item.importe),
        glosa: item.glosa,
        referencias: [...new Set(item.respaldos.map(({ referencia }) => referencia))],
        personas: item.personas.map((persona) => nombres.get(persona)).filter(Boolean),
      };
    };
    const propuesta = (p: Propuesta): Fila => ({
      ...p,
      banco: p.banco.map(pintarBanco),
      libro: p.libro.map(pintarLibro),
      alternativas: p.alternativas.map((otra) => ({
        banco: otra.banco.map(pintarBanco),
        libro: otra.libro.map(pintarLibro),
        razones: otra.razones,
      })),
    });
    return { banco: pintarBanco, libro: pintarLibro, propuesta };
  }
}
