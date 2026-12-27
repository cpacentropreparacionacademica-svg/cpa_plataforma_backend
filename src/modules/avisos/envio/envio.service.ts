import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { INSTANTE } from '../avisos.sql';
import { endpointConocido } from './destinos';
import { LlavesIos, LlavesWeb, llavesIos, llavesWeb } from './llaves';
import { firmar, Mensaje, paraIphone, paraNavegador } from './mensajes';
import { Respuesta, Transporte } from './transporte';

interface Envio extends Mensaje {
  id_envio: string;
  id_dispositivo: string;
  canal: 'WEB' | 'IOS';
  direccion: string;
  p256dh: string;
  auth: string;
  intentos: number;
}

const POR_VEZ = 20;
const INTENTOS = 4;
/** Mayor que lo que tarda un envío: si el servidor cae a la mitad, otro lo retoma después. */
const APARTADO = "interval '2 minutes'";
const FIRMA_IOS_MS = 40 * 60_000;

/** ¿Dejó de existir el equipo? Un 403 es de las llaves de CPA: el equipo no tiene la culpa y se conserva. */
const esBaja = (canal: string, estado: number, motivo = '') =>
  estado === 410 || (canal === 'WEB' ? estado === 404 : ['BadDeviceToken', 'Unregistered'].includes(motivo));

/** Vacía la cola de envíos. Nunca dentro de una transacción: cada paso con la base es una sola sentencia. */
@Injectable()
export class EnvioService {
  private readonly logger = new Logger(EnvioService.name);
  private readonly web: LlavesWeb | null;
  private readonly ios: LlavesIos | null;
  private firmaIos = { texto: '', hasta: 0 };

  constructor(
    private readonly dataSource: DataSource,
    private readonly transporte: Transporte,
    config: ConfigService,
  ) {
    const leer = (nombre: string) => String(config.get<string>(nombre) ?? '').trim();
    this.web = this.preparar('web', () => llavesWeb(leer));
    this.ios = this.preparar('de iPhone', () => llavesIos(leer));
  }

  llave() {
    return { web: this.web?.publica ?? null, ios: this.ios !== null };
  }

  /**
   * Envía lo pendiente, o solo lo de un aviso. Dos servidores pueden hacerlo a la vez: cada envío lo
   * aparta uno solo. Devuelve cuántos aceptó el servicio.
   */
  async enviar(idAviso: string | null = null, seguir: () => boolean = () => true): Promise<number> {
    const canales = [this.web && 'WEB', this.ios && 'IOS'].filter(Boolean);
    let aceptados = 0;
    while (canales.length && seguir()) {
      const envios = await this.apartar(canales, idAviso);
      const resultados = await Promise.all(envios.map((envio) => this.uno(envio)));
      aceptados += resultados.filter(Boolean).length;
      if (envios.length < POR_VEZ) break;
    }
    return aceptados;
  }

  private apartar(canales: unknown[], idAviso: string | null): Promise<Envio[]> {
    return this.dataSource.query(
      `WITH elegidos AS MATERIALIZED (
         SELECT e.id_envio FROM servicios_educativos.aviso_envio e
           JOIN servicios_educativos.aviso a USING (id_aviso)
           JOIN servicios_educativos.aviso_dispositivo d USING (id_dispositivo)
           JOIN persona.persona_usuario u ON u.id_persona = d.id_persona
          WHERE e.estado = 'PENDIENTE' AND e.proximo <= ${INSTANTE} AND a.vence > ${INSTANTE}
            AND a.retirado IS NULL AND a.leido IS NULL
            -- El equipo pudo pasar a otra persona después de encolarlo.
            AND d.id_persona = a.id_persona AND LOWER(COALESCE(u.estado_registro, 'activo')) = 'activo'
            AND d.canal = ANY ($1::text[]) AND ($2::bigint IS NULL OR e.id_aviso = $2)
          ORDER BY e.id_envio LIMIT ${POR_VEZ} FOR UPDATE OF e SKIP LOCKED),
       apartados AS (
         UPDATE servicios_educativos.aviso_envio e SET intentos = e.intentos + 1, proximo = ${INSTANTE} + ${APARTADO}
           FROM elegidos WHERE e.id_envio = elegidos.id_envio RETURNING e.id_envio, e.id_aviso, e.id_dispositivo, e.intentos)
       SELECT e.id_envio::text, e.id_dispositivo::text, e.intentos, d.canal, d.direccion, d.p256dh, d.auth,
              a.id_aviso::text AS id, a.tipo, a.titulo, a.texto, a.enlace,
              GREATEST(CEIL(EXTRACT(EPOCH FROM a.vence - ${INSTANTE})), 1)::int AS vigencia
         FROM apartados e JOIN servicios_educativos.aviso a USING (id_aviso)
         JOIN servicios_educativos.aviso_dispositivo d USING (id_dispositivo)`,
      [canales, idAviso],
    ) as Promise<Envio[]>;
  }

  private async uno(envio: Envio): Promise<boolean> {
    try {
      const { estado, esperar, motivo } = await this.entregar(envio);
      if (esBaja(envio.canal, estado, motivo)) {
        // Ese equipo ya no recibe avisos. Con él se van sus envíos.
        await this.dataSource.query(
          `DELETE FROM servicios_educativos.aviso_dispositivo WHERE id_dispositivo = $1 AND direccion = $2`,
          [envio.id_dispositivo, envio.direccion],
        );
        return false;
      }
      const aceptado = estado >= 200 && estado < 300;
      const reintentar = (estado === 0 || estado === 429 || estado >= 500) && envio.intentos < INTENTOS;
      if (!aceptado)
        this.logger.warn(`Aviso no entregado (${envio.canal}, respuesta ${estado}${motivo ? ` ${motivo}` : ''}).`);
      // 30 s, 2 min, 8 min; o lo que pida el servicio, hasta una hora.
      const espera = Math.min(Math.max(30 * 4 ** (envio.intentos - 1), esperar ?? 0), 3600);
      await this.dataSource.query(
        `UPDATE servicios_educativos.aviso_envio
            SET estado = $2, respuesta = $3, proximo = ${INSTANTE} + make_interval(secs => $4) WHERE id_envio = $1`,
        [envio.id_envio, aceptado ? 'ENVIADO' : reintentar ? 'PENDIENTE' : 'FALLIDO', estado, espera],
      );
      return aceptado;
    } catch (error) {
      // Queda apartado y se vuelve a intentar. Los demás siguen.
      this.logger.warn(`Un aviso no se pudo enviar: ${(error as Error).name}.`);
      return false;
    }
  }

  private async entregar({ canal, direccion, p256dh, auth, ...envio }: Envio): Promise<Respuesta> {
    const { id, tipo, titulo, texto, enlace, vigencia } = envio;
    const mensaje: Mensaje = { id, tipo, titulo, texto, enlace, vigencia };
    if (canal === 'IOS') {
      const llaves = this.ios as LlavesIos;
      return this.transporte.ios(paraIphone(mensaje, direccion, llaves, this.firma(llaves)));
    }
    // Se comprueba también aquí: lo guardado pudo entrar por otro camino.
    if (!endpointConocido(direccion)) return { estado: 410 };
    return this.transporte.web(paraNavegador(mensaje, { direccion, p256dh, auth }, this.web as LlavesWeb));
  }

  /** APNs rechaza una firma de más de una hora y también que se renueve a cada envío. */
  private firma({ idLlave, idEquipo, privada }: LlavesIos): string {
    if (Date.now() >= this.firmaIos.hasta) {
      const texto = firmar({ kid: idLlave }, { iss: idEquipo, iat: Math.floor(Date.now() / 1000) }, privada);
      this.firmaIos = { texto, hasta: Date.now() + FIRMA_IOS_MS };
    }
    return this.firmaIos.texto;
  }

  /** Una llave mal copiada apaga su canal; no impide que arranque la API. No se escribe su contenido. */
  private preparar<T>(canal: string, leer: () => T | null): T | null {
    try {
      const llaves = leer();
      if (!llaves) this.logger.log(`Avisos ${canal} apagados: faltan variables. La bandeja funciona igual.`);
      return llaves;
    } catch {
      this.logger.warn(`Avisos ${canal} apagados: sus variables no son válidas. Revisa docs/endpoints/avisos.md.`);
      return null;
    }
  }
}
