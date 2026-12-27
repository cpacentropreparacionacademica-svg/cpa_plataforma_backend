import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import type { AuthUser } from '../../common/types/auth-user.type';
import type { DispositivoDto, QuitarDispositivoDto } from './avisos.dto';
import { clavesValidas, endpointConocido } from './envio/destinos';

/** Con más, se olvida el más antiguo. */
const MAXIMO = 10;
const TOKEN_IOS = /^[0-9a-f]{64,200}$/;

const invalido = (field: string, mensaje: string) =>
  new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, mensaje, { code: 'DISPOSITIVO_NO_VALIDO', field });

/** A qué equipos se le avisa a cada persona. */
@Injectable()
export class DispositivosService {
  constructor(private readonly dataSource: DataSource) {}

  /** El equipo queda para quien lo registra ahora, aunque antes fuera de otra persona. */
  async registrar({ idPersona, id_sesion }: AuthUser, datos: DispositivoDto) {
    const { direccion, p256dh, auth } = this.leer(datos);
    const guardados = (await this.dataSource.query(
      // La sesión se bloquea: si se cierra en este instante, o no se registra o se borra al cerrarla.
      `WITH sesion AS MATERIALIZED (
         SELECT id_sesion, id_persona, metadata->>'deviceTokenHash' AS huella FROM seguridad.sesion
          WHERE id_sesion = $1 AND id_persona = $2 AND esta_activa FOR SHARE),
       guardado AS (
         INSERT INTO servicios_educativos.aviso_dispositivo AS d (id_persona, canal, direccion, p256dh, auth, nombre, id_sesion, huella_equipo)
         SELECT id_persona, $3, $4, $5, $6, $7, id_sesion, huella FROM sesion
         ON CONFLICT (direccion) DO UPDATE
           SET id_persona = EXCLUDED.id_persona, canal = EXCLUDED.canal, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
               nombre = EXCLUDED.nombre, id_sesion = EXCLUDED.id_sesion, huella_equipo = EXCLUDED.huella_equipo, registrado = now()
           -- La aplicación lo registra cada vez que se abre: sin cambios no se escribe ni se audita.
           WHERE (d.id_persona, d.canal, d.p256dh, d.auth, d.nombre, d.id_sesion, d.huella_equipo) IS DISTINCT FROM
                 (EXCLUDED.id_persona, EXCLUDED.canal, EXCLUDED.p256dh, EXCLUDED.auth, EXCLUDED.nombre, EXCLUDED.id_sesion, EXCLUDED.huella_equipo)
         RETURNING d.id_dispositivo)
       SELECT id_dispositivo::text AS id FROM guardado
       UNION ALL
       SELECT d.id_dispositivo::text FROM servicios_educativos.aviso_dispositivo d JOIN sesion USING (id_sesion)
        WHERE d.direccion = $4 AND NOT EXISTS (SELECT 1 FROM guardado)`,
      [id_sesion ?? null, idPersona, datos.canal, direccion, p256dh, auth, datos.nombre?.trim() || null],
    )) as Array<{ id: string }>;
    if (!guardados.length) {
      throw new ErrorNegocio(HttpStatus.UNAUTHORIZED, 'Tu sesión se cerró. Vuelve a ingresar.', {
        code: 'SESION_CERRADA',
      });
    }
    await this.dataSource.query(
      `DELETE FROM servicios_educativos.aviso_dispositivo WHERE id_dispositivo IN (
         SELECT id_dispositivo FROM servicios_educativos.aviso_dispositivo WHERE id_persona = $1
          ORDER BY registrado DESC, id_dispositivo DESC OFFSET ${MAXIMO})`,
      [idPersona],
    );
    return { id: guardados[0].id };
  }

  /** Responde igual exista o no: no dice si ese equipo es de otra persona. */
  async quitar(idPersona: string, { endpoint, token }: QuitarDispositivoDto) {
    const direccion = endpoint ? endpointConocido(endpoint) : token?.toLowerCase();
    if (direccion) {
      await this.dataSource.query(
        `DELETE FROM servicios_educativos.aviso_dispositivo WHERE id_persona = $1 AND direccion = $2`,
        [idPersona, direccion],
      );
    }
    return { quitado: true };
  }

  private leer({ canal, endpoint, p256dh, auth, token }: DispositivoDto) {
    if (canal === 'IOS') {
      const direccion = (token ?? '').toLowerCase();
      if (!TOKEN_IOS.test(direccion)) throw invalido('token', 'El iPhone no envió un identificador válido.');
      return { direccion, p256dh: null, auth: null };
    }
    const direccion = endpointConocido(endpoint ?? '');
    if (!direccion) throw invalido('endpoint', 'Este navegador usa un servicio de avisos que CPA no admite.');
    if (!clavesValidas(p256dh ?? '', auth ?? '')) {
      throw invalido('p256dh', 'El navegador no envió claves válidas. Activa los avisos otra vez.');
    }
    return { direccion, p256dh, auth };
  }
}
