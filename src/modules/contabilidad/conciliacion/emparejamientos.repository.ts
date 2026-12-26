import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { conflicto } from '../gestion/gestion.comun';

export interface GrupoNuevo {
  banco: string[];
  libro: string[];
  origen: 'SEGURO' | 'PROBABLE' | 'MANUAL' | 'ASIENTO';
  puntaje: number | null;
  razones: string[];
}

@Injectable()
export class EmparejamientosRepository {
  /** Todos los grupos en dos sentencias. La base comprueba que cada uno sume lo mismo de los dos lados. */
  async crear(manager: EntityManager, idCuenta: string, grupos: GrupoNuevo[], usuario: string): Promise<string[]> {
    if (!grupos.length) return [];
    await this.exigirLibres(manager, grupos);
    const creados = (await manager.query(
      `WITH datos AS (
         SELECT x.orden, x.g FROM json_array_elements($2::json) WITH ORDINALITY x(g, orden)),
       fechas AS (
         SELECT d.orden, GREATEST(
             (SELECT MAX(m.fecha) FROM contabilidad.movimiento_banco m
               WHERE m.id_movimiento_banco IN (SELECT v::bigint FROM json_array_elements_text(d.g->'banco') v)),
             (SELECT MAX(t.fecha_transaccion) FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.transaccion t USING (id_transaccion)
               WHERE m.id_movimiento IN (SELECT v::bigint FROM json_array_elements_text(d.g->'libro') v))) AS hasta
           FROM datos d),
       numerados AS (
         SELECT d.*, f.hasta, nextval(pg_get_serial_sequence('contabilidad.conciliacion_grupo', 'id_grupo')) AS id
           FROM datos d JOIN fechas f USING (orden)),
       insertados AS (
         INSERT INTO contabilidad.conciliacion_grupo (id_grupo, id_cuenta_bancaria, hasta, origen, puntaje, razones, confirmado_por)
         SELECT id, $1, hasta, g->>'origen', (g->>'puntaje')::smallint, (g->'razones')::jsonb, $3 FROM numerados)
       SELECT id::text, orden::int FROM numerados ORDER BY orden`,
      [idCuenta, JSON.stringify(grupos), usuario],
    )) as Array<{ id: string; orden: number }>;
    const items = creados.flatMap(({ id, orden }) => [
      ...grupos[orden - 1].banco.map((banco) => ({ grupo: id, banco, libro: null })),
      ...grupos[orden - 1].libro.map((libro) => ({ grupo: id, banco: null, libro })),
    ]);
    await manager.query(
      `INSERT INTO contabilidad.conciliacion_item (id_grupo, id_movimiento_banco, id_movimiento)
       SELECT grupo, banco, libro FROM json_to_recordset($1::json) x(grupo bigint, banco bigint, libro bigint)`,
      [JSON.stringify(items)],
    );
    return creados.map(({ id }) => id);
  }

  private async exigirLibres(manager: EntityManager, grupos: GrupoNuevo[]): Promise<void> {
    const [{ ocupados }] = (await manager.query(
      `SELECT COUNT(*)::int AS ocupados FROM contabilidad.conciliacion_item
        WHERE vigente AND (id_movimiento_banco = ANY ($1::bigint[]) OR id_movimiento = ANY ($2::bigint[]))`,
      [grupos.flatMap(({ banco }) => banco), grupos.flatMap(({ libro }) => libro)],
    )) as Array<{ ocupados: number }>;
    if (ocupados) {
      throw conflicto('YA_CONCILIADO', 'Alguno de esos movimientos ya está conciliado. Vuelve a cargar la lista.');
    }
  }
}
