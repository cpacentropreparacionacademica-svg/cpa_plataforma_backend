import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ClientHttp2Session, connect, constants } from 'http2';
import { request } from 'https';
import type { Peticion } from './mensajes';

/** `estado` 0: no hubo respuesta. `esperar`: segundos que pide el servicio antes de reintentar. */
export interface Respuesta {
  estado: number;
  esperar?: number;
}

const ESPERA_MS = 10_000;
const segundos = (valor: unknown) => (/^\d{1,6}$/.test(String(valor ?? '')) ? Number(valor) : undefined);

/** La única puerta a internet de los avisos. Las pruebas la reemplazan. No sigue redirecciones. */
@Injectable()
export class Transporte implements OnModuleDestroy {
  private sesion?: ClientHttp2Session;
  private readonly corte = new AbortController();

  web({ url, cabeceras, cuerpo }: Peticion): Promise<Respuesta> {
    return new Promise((resolver) => {
      const signal = AbortSignal.any([this.corte.signal, AbortSignal.timeout(ESPERA_MS)]);
      const headers = { ...cabeceras, 'Content-Length': String(cuerpo.length) };
      const envio = request(url, { method: 'POST', headers, signal }, (respuesta) => {
        // El cuerpo no interesa, pero sin leerlo la conexión no se libera.
        respuesta.on('error', () => undefined).resume();
        resolver({ estado: respuesta.statusCode ?? 0, esperar: segundos(respuesta.headers['retry-after']) });
      });
      envio.on('error', () => resolver({ estado: 0 }));
      envio.end(cuerpo);
    });
  }

  /** APNs solo habla HTTP/2 y pide reutilizar la conexión. */
  ios({ url, cabeceras, cuerpo }: Peticion): Promise<Respuesta> {
    const { origin, pathname } = new URL(url);
    return new Promise((resolver) => {
      const flujo = this.conexion(origin).request({ ':method': 'POST', ':path': pathname, ...cabeceras });
      let respuesta: Respuesta = { estado: 0 };
      flujo.setTimeout(ESPERA_MS, () => flujo.close(constants.NGHTTP2_CANCEL));
      flujo.on('response', (cabecera) => {
        respuesta = { estado: Number(cabecera[':status'] ?? 0), esperar: segundos(cabecera['retry-after']) };
      });
      flujo.on('error', () => undefined);
      flujo.on('close', () => resolver(respuesta));
      flujo.resume();
      flujo.end(cuerpo);
    });
  }

  onModuleDestroy(): void {
    this.corte.abort();
    this.sesion?.destroy();
  }

  private conexion(origen: string): ClientHttp2Session {
    if (this.sesion && !this.sesion.closed && !this.sesion.destroyed) return this.sesion;
    const sesion = connect(origen);
    const soltar = () => {
      if (this.sesion === sesion) this.sesion = undefined;
    };
    sesion.on('error', soltar).on('goaway', soltar).on('close', soltar);
    sesion.setTimeout(5 * 60_000, () => sesion.close());
    sesion.unref();
    this.sesion = sesion;
    return sesion;
  }
}
