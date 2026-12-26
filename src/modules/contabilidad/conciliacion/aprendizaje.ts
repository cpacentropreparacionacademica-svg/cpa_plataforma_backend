import { EntityManager } from 'typeorm';
import { cargarAlias, personasDe } from './fuentes';
import { palabrasDeNombre, patronDeConcepto, Nombres } from './motor/nombres';
import { LineaBanco } from './motor/tipos';

const MAX_PERSONAS = 3;

interface Leccion {
  patron: string;
  id_persona: string;
}

/** Nombre del pagador tal como lo escribe el banco, si parece un nombre: de 2 a 6 palabras. */
export function patronDePagador(linea: LineaBanco): string | null {
  const nombre = [...new Set(palabrasDeNombre({ detalle: linea.detalle, referencia: null }))];
  return nombre.length >= 2 && nombre.length <= 6 ? nombre.join(' ').slice(0, 120) : null;
}

/** Qué enseña cada pareja confirmada: este nombre pagó por esta persona. Solo si CPA no lo sabía ya. */
async function lecciones(manager: EntityManager, grupos: string[]): Promise<Leccion[]> {
  const filas = (await manager.query(
    `SELECT i.id_grupo::text AS grupo, m.id_movimiento_banco::text AS id, m.fecha::text AS fecha, 0 AS importe, NULL AS referencia, m.detalle,
            (SELECT array_agg(DISTINCT l.id_transaccion::text) FROM contabilidad.conciliacion_item o
               JOIN contabilidad.transaccion_movimiento_cuenta l ON l.id_movimiento = o.id_movimiento WHERE o.id_grupo = i.id_grupo) AS asientos
       FROM contabilidad.conciliacion_item i JOIN contabilidad.movimiento_banco m USING (id_movimiento_banco)
      WHERE i.id_grupo = ANY ($1::bigint[]) AND m.importe > 0`,
    [grupos],
  )) as Array<LineaBanco & { asientos: string[] | null }>;
  const deAsiento = await personasDe(manager, [...new Set(filas.flatMap(({ asientos }) => asientos ?? []))]);
  const utiles = filas
    .map((fila) => {
      const personas = new Set((fila.asientos ?? []).flatMap((id) => deAsiento.get(id) ?? []));
      return { ...fila, personas: [...personas].filter((id) => /^\d+$/.test(id)) };
    })
    .filter(({ personas }) => personas.length > 0 && personas.length <= MAX_PERSONAS);
  const alias = await cargarAlias(manager, [...new Set(utiles.flatMap(({ personas }) => personas))]);
  const nombres = new Nombres(alias, [], utiles);
  return utiles.flatMap((linea) => {
    const patron = patronDePagador(linea);
    if (!patron) return [];
    return linea.personas
      .filter((persona) => !nombres.nombradas(linea.id).has(persona))
      .map((id_persona) => ({ patron, id_persona }));
  });
}

export async function aprenderPagadores(manager: EntityManager, grupos: string[], usuario: string): Promise<number> {
  const nuevas = await lecciones(manager, grupos);
  await manager.query(
    `INSERT INTO contabilidad.conciliacion_regla (tipo, patron, id_persona, veces, creado_por)
     SELECT 'PAGADOR', x.patron, x.id_persona, COUNT(*), $2 FROM json_to_recordset($1::json) x(patron text, id_persona bigint) GROUP BY 2, 3
     ON CONFLICT (tipo, patron, COALESCE(id_persona, 0)) WHERE activa
     DO UPDATE SET veces = conciliacion_regla.veces + EXCLUDED.veces, usado_en = now()`,
    [JSON.stringify(nuevas), usuario],
  );
  return nuevas.length;
}

/** Al deshacer se desaprende. Lo que una persona editó a mano no se toca. */
export async function olvidarPagadores(manager: EntityManager, grupos: string[]): Promise<void> {
  const deshechas = JSON.stringify(await lecciones(manager, grupos));
  await manager.query(
    `UPDATE contabilidad.conciliacion_regla r SET veces = GREATEST(r.veces - x.veces, 0)
       FROM (SELECT patron, id_persona, COUNT(*)::int AS veces FROM json_to_recordset($1::json) d(patron text, id_persona bigint) GROUP BY 1, 2) x
      WHERE r.tipo = 'PAGADOR' AND r.activa AND r.origen = 'APRENDIDA' AND r.patron = x.patron AND r.id_persona = x.id_persona`,
    [deshechas],
  );
  await manager.query(
    `DELETE FROM contabilidad.conciliacion_regla WHERE veces = 0 AND origen = 'APRENDIDA' AND tipo = 'PAGADOR'`,
  );
}

export async function aprenderConcepto(
  manager: EntityManager,
  detalle: string | null,
  clase: string,
  idCuenta: string,
  usuario: string,
): Promise<boolean> {
  const patron = patronDeConcepto(detalle).slice(0, 120).trim();
  if (!patron) return false;
  // Lo último que eligió el contador es lo que vale la próxima vez.
  await manager.query(
    `INSERT INTO contabilidad.conciliacion_regla (tipo, patron, clase, id_cuenta, creado_por) VALUES ('CONCEPTO', $1, $2, $3, $4)
     ON CONFLICT (tipo, patron, COALESCE(id_persona, 0)) WHERE activa
     DO UPDATE SET clase = EXCLUDED.clase, id_cuenta = EXCLUDED.id_cuenta, veces = conciliacion_regla.veces + 1, usado_en = now()`,
    [patron, clase, idCuenta, usuario],
  );
  return true;
}
