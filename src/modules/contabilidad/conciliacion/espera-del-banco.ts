import { EntityManager } from 'typeorm';
import { FERIADOS } from './fuentes';
import { Calendario } from './motor/fechas';

/**
 * ¿El extracto vigente de la cuenta del QR ya cubre, sin huecos, todos los días en que el banco pudo asentar
 * un pago de esa fecha? Con la misma ventana y el mismo calendario con que se concilia.
 */
export async function esperaDelBanco(db: Pick<EntityManager, 'query'>): Promise<(fecha: string) => boolean> {
  const extractos = (await db.query(
    `SELECT e.desde::text, e.hasta::text, b.dias_ventana AS ventana
       FROM contabilidad.configuracion_cuenta_operativa o
       JOIN contabilidad.cuenta_bancaria_libro l USING (id_cuenta)
       JOIN contabilidad.cuenta_bancaria b USING (id_cuenta_bancaria)
       JOIN contabilidad.extracto_bancario e USING (id_cuenta_bancaria)
      WHERE o.codigo = 'CANAL_COBRO_QR' AND e.estado = 'VIGENTE' ORDER BY e.desde`,
  )) as Array<{ desde: string; hasta: string; ventana: number }>;
  if (!extractos.length) return () => false;
  const feriados = (await db.query(FERIADOS.sql)) as Array<{ fecha: string }>;
  const calendario = new Calendario(feriados.map(({ fecha }) => fecha));
  const tramos = extractos.map(({ desde, hasta }) => [calendario.numero(desde), calendario.numero(hasta)]);
  return (fecha) => {
    let falta = calendario.numero(fecha);
    for (const [desde, hasta] of tramos) if (desde <= falta) falta = Math.max(falta, hasta + 1);
    return falta > calendario.numero(calendario.ultimoDia(fecha, extractos[0].ventana));
  };
}
