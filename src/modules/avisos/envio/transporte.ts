import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ClientHttp2Session, connect, SecureClientSessionOptions } from 'http2';
import { request } from 'https';
import type { Peticion } from './mensajes';

/** `estado` 0: no hubo respuesta. `esperar`: segundos que pide el servicio antes de reintentar. */
export interface Respuesta {
  estado: number;
  esperar?: number;
  /** Solo iPhone: por qué lo rechazó, con el nombre que le da Apple. */
  motivo?: string;
}

/** Todo el envío, con conexión incluida. Debe alcanzar para probar una segunda dirección del servicio. */
const ESPERA_MS = 20_000;
/** Node abandona cada dirección a los 250 ms y desde el servidor Apple tarda más en aceptar la conexión. */
const CONEXION = { autoSelectFamilyAttemptTimeout: 8000 };
const motivoDe = (cuerpo: string) => /"reason"\s*:\s*"(\w{1,60})"/.exec(cuerpo)?.[1];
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
      const envio = request(url, { method: 'POST', headers, signal, ...CONEXION }, (respuesta) => {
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
      const sesion = this.conexion(origin);
      const flujo = sesion.request({ ':method': 'POST', ':path': pathname, ...cabeceras });
      let respuesta: Respuesta = { estado: 0 };
      let motivo = '';
      const tope = setTimeout(() => {
        flujo.destroy();
        // Si ni siquiera conectó, el siguiente empieza con otra conexión.
        if (sesion.connecting) sesion.destroy();
      }, ESPERA_MS);
      flujo.on('response', (cabecera) => {
        respuesta = { estado: Number(cabecera[':status'] ?? 0), esperar: segundos(cabecera['retry-after']) };
      });
      flujo.on('error', () => undefined);
      flujo.on('data', (parte: Buffer) => (motivo = (motivo + parte.toString()).slice(0, 500)));
      flujo.on('close', () => {
        clearTimeout(tope);
        resolver({ ...respuesta, motivo: motivoDe(motivo) });
      });
      flujo.end(cuerpo);
    });
  }

  onModuleDestroy(): void {
    this.corte.abort();
    this.sesion?.destroy();
  }

  private conexion(origen: string): ClientHttp2Session {
    if (this.sesion && !this.sesion.closed && !this.sesion.destroyed) return this.sesion;
    const sesion = connect(origen, CONEXION as SecureClientSessionOptions);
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
