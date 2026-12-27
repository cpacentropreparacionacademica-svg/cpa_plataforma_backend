import type { Db, Fila } from '../cobros.comun';

/** El grupo del plan que reúne lo que deben los alumnos, con la cuenta general que no es de nadie. */
const POR_COBRAR = '1.1.02.01';

/**
 * Lo que deben todos los alumnos contra el mayor, sin filtros. `por_cobrar` es lo que se ve en pantalla;
 * con lo cobrado que espera el check y menos lo que un asiento manual dejó a favor, es lo que dicen los
 * libros. Lo que la cuenta general tiene sin alumno va aparte: puede ser negativo si se repartió de más.
 */
export async function enLibros(db: Db): Promise<Fila> {
  const [fila] = (await db.query(
    `SELECT x.por_cobrar::text, x.por_revisar::text, x.a_favor_en_cuenta::text, y.de_alumnos::text, y.sin_alumno::text,
            (y.de_alumnos + y.sin_alumno)::text AS total, x.por_cobrar + x.por_revisar - x.a_favor_en_cuenta = y.de_alumnos AS cuadra
       FROM (SELECT COALESCE(SUM(p.saldo - p.apartado) FILTER (WHERE p.saldo > 0), 0)::numeric(14,2) AS por_cobrar, COALESCE(SUM(p.apartado), 0)::numeric(14,2) AS por_revisar,
                    COALESCE(-SUM(p.saldo) FILTER (WHERE p.saldo < 0), 0)::numeric(14,2) AS a_favor_en_cuenta
               FROM (SELECT saldo, CASE WHEN saldo > 0 THEN contabilidad.fn_apartado_partida(id_partida) ELSE 0 END AS apartado
                       FROM contabilidad.partida_abierta WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND saldo <> 0) p) x
      CROSS JOIN (SELECT COALESCE(SUM(m.debe - m.haber) FILTER (WHERE a.es), 0)::numeric(14,2) AS de_alumnos,
                         COALESCE(SUM(m.debe - m.haber) FILTER (WHERE NOT a.es), 0)::numeric(14,2) AS sin_alumno
                    FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
                    JOIN contabilidad.transaccion_movimiento_cuenta m USING (id_cuenta)
                   CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM contabilidad.cuenta_asignacion z WHERE z.id_cuenta = c.id_cuenta
                                          AND z.entidad_tipo = 'ESTUDIANTE_CXC' AND z.id_persona_estudiante IS NOT NULL) AS es) a
                   WHERE g.codigo = $1) y`,
    [POR_COBRAR],
  )) as Fila[];
  return fila;
}
