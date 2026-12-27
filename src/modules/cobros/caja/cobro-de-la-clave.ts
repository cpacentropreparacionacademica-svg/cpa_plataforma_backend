import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { Db } from '../cobros.comun';

export const REGISTRAR = 'cobro.registrar';
const OTRO_CONTENIDO = 'IDEMPOTENCIA_CONTENIDO_DISTINTO';

/**
 * «Este envío ya se registró con otros datos»: dice qué cobro salió de ese envío, para abrir ese y no el
 * último del alumno. Solo a quien lo registró; si la clave fue de otra operación, `null`.
 */
export async function conCobroDeEsaClave(
  db: Db,
  error: unknown,
  { idUsuario, clave }: SolicitudIdempotente,
): Promise<unknown> {
  if (!(error instanceof ErrorNegocio)) return error;
  const { message, error: detalle } = error.getResponse() as { message: string; error: { code: string } };
  if (detalle.code !== OTRO_CONTENIDO) return error;
  const [cobro] = (await db.query(
    `SELECT c.id_cobro::text AS id, c.numero FROM infraestructura.operacion_idempotente o
       JOIN contabilidad.cobro_caja c ON c.id_cobro::text = o.respuesta->>'id' AND c.id_usuario_creador = o.id_usuario::bigint
      WHERE o.id_usuario = $1 AND o.clave = $2 AND o.operacion = $3`,
    [idUsuario ?? '0', clave, REGISTRAR],
  )) as Array<{ id: string; numero: string }>;
  return new ErrorNegocio(HttpStatus.CONFLICT, message, { code: OTRO_CONTENIDO, datos: { cobro: cobro ?? null } });
}
