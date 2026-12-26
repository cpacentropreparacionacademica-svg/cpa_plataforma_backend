import type { EntityManager } from 'typeorm';

type Columna = 'debe' | 'descuento' | 'por_autorizar' | 'saldo_a_favor';
const COLUMNAS: Columna[] = ['debe', 'descuento', 'por_autorizar', 'saldo_a_favor'];

export interface Traslado {
  idEstudiante: string;
  de: Columna;
  a: Columna;
  /** Sin él, todo lo que haya en `de`. */
  importe?: string;
}

/**
 * Otra versión de lo declarado que solo mueve un importe de una columna a otra: la suma sigue
 * siendo la misma. Lo que pasaría a deuda se cubre antes con lo que haya pagado de más. Lo contado, el QR y las horas reservadas no cambian.
 */
export async function otraVersion(
  manager: EntityManager,
  declaracion: { id: string; version: number },
  { idEstudiante, de, a, importe }: Traslado,
  { tipo, motivo, idPersona }: { tipo: string; motivo: string; idPersona: string },
): Promise<void> {
  await manager.query(`SELECT set_config('cpa.evento', $1, true), set_config('cpa.motivo', $2, true)`, [tipo, motivo]);
  await manager.query(
    `UPDATE contabilidad.declaracion_cobro SET version = version + 1, id_usuario_modificacion = $2 WHERE id_declaracion = $1`,
    [declaracion.id, idPersona],
  );
  await manager.query(`SELECT set_config('cpa.evento', '', true), set_config('cpa.motivo', '', true)`);
  const conTraslado = COLUMNAS.map(
    (columna) =>
      `${columna}${columna === de ? ' - traslado' : ''}${columna === a ? ' + traslado' : ''}${columna === 'debe' ? ' - cubierto' : ''}`,
  );
  await manager.query(
    `INSERT INTO contabilidad.declaracion_alumno
       (id_declaracion, version, id_estudiante, falta, precio, efectivo, qr, referencia_qr, minutos_paquete, valor_paquete,
        queda_a_favor, descuento_motivo, descuento_por, ${COLUMNAS.join(', ')})
     SELECT id_declaracion, version + 1, id_estudiante, falta, precio, efectivo, qr, referencia_qr, minutos_paquete, valor_paquete,
            queda_a_favor - cubierto, descuento_motivo, descuento_por, ${conTraslado.join(', ')}
       FROM (SELECT x.*, ${a === 'debe' ? 'LEAST(x.queda_a_favor, x.traslado)' : '0'} AS cubierto
               FROM (SELECT *, CASE WHEN id_estudiante = $3 THEN COALESCE($4::numeric, ${de}) ELSE 0 END AS traslado
                       FROM contabilidad.declaracion_alumno WHERE id_declaracion = $1 AND version = $2) x) a`,
    [declaracion.id, declaracion.version, idEstudiante, importe ?? null],
  );
}
