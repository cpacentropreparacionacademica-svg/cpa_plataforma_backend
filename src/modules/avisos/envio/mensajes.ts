import { createCipheriv, createECDH, createHmac, KeyObject, randomBytes, sign } from 'crypto';
import type { LlavesIos, LlavesWeb } from './llaves';

/** Lo único que sale del servidor. `enlace` es siempre una ruta de la web, nunca una dirección completa. */
export interface Mensaje {
  id: string;
  tipo: string;
  titulo: string;
  texto: string;
  enlace: string;
  /** Segundos durante los que todavía sirve. */
  vigencia: number;
}
export interface Peticion {
  url: string;
  cabeceras: Record<string, string>;
  cuerpo: Buffer;
}

const b64 = (dato: Buffer | string) => Buffer.from(dato).toString('base64url');
const hmac = (llave: Buffer, ...partes: Buffer[]) => createHmac('sha256', llave).update(Buffer.concat(partes)).digest();
const UNO = Buffer.from([1]);
const TAMANO_REGISTRO = 4096;

/** JWT ES256, el que piden VAPID y APNs. */
export function firmar(cabecera: object, datos: object, llave: KeyObject): string {
  const contenido = `${b64(JSON.stringify({ alg: 'ES256', ...cabecera }))}.${b64(JSON.stringify(datos))}`;
  return `${contenido}.${b64(sign('sha256', Buffer.from(contenido), { key: llave, dsaEncoding: 'ieee-p1363' }))}`;
}

/** Cifra para el navegador que se suscribió (RFC 8291, aes128gcm). Falla si `p256dh` no es un punto de la curva. */
export function cifrar(
  texto: Buffer,
  { p256dh, auth }: { p256dh: string; auth: string },
  azar: { privada?: Buffer; sal?: Buffer } = {},
): Buffer {
  const suya = Buffer.from(p256dh, 'base64url');
  const curva = createECDH('prime256v1');
  if (azar.privada) curva.setPrivateKey(azar.privada);
  else curva.generateKeys();
  const mia = curva.getPublicKey();
  const sal = azar.sal ?? randomBytes(16);
  const comun = hmac(Buffer.from(auth, 'base64url'), curva.computeSecret(suya));
  const material = hmac(comun, Buffer.from('WebPush: info\0'), suya, mia, UNO);
  const base = hmac(sal, material);
  const llave = hmac(base, Buffer.from('Content-Encoding: aes128gcm\0'), UNO).subarray(0, 16);
  const nonce = hmac(base, Buffer.from('Content-Encoding: nonce\0'), UNO).subarray(0, 12);
  const cifrador = createCipheriv('aes-128-gcm', llave, nonce);
  const tamano = Buffer.alloc(5);
  tamano.writeUInt32BE(TAMANO_REGISTRO);
  tamano.writeUInt8(mia.length, 4);
  // El 2 marca el último registro.
  const cifrado = Buffer.concat([cifrador.update(texto), cifrador.update(Buffer.from([2])), cifrador.final()]);
  return Buffer.concat([sal, tamano, mia, cifrado, cifrador.getAuthTag()]);
}

export function paraNavegador(
  { vigencia, ...mensaje }: Mensaje,
  destino: { direccion: string; p256dh: string; auth: string },
  llaves: LlavesWeb,
): Peticion {
  const url = new URL(destino.direccion);
  const vence = Math.floor(Date.now() / 1000) + 12 * 3600;
  const token = firmar({ typ: 'JWT' }, { aud: url.origin, exp: vence, sub: llaves.contacto }, llaves.privada);
  return {
    url: url.href,
    cabeceras: {
      Authorization: `vapid t=${token}, k=${llaves.publica}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(vigencia),
      Urgency: 'high',
      // Si se envía otra vez, reemplaza al que todavía no se entregó.
      Topic: `aviso-${mensaje.id}`,
    },
    cuerpo: cifrar(Buffer.from(JSON.stringify(mensaje)), destino),
  };
}

export function paraIphone(
  { vigencia, titulo, texto, ...resto }: Mensaje,
  token: string,
  llaves: LlavesIos,
  firma: string,
): Peticion {
  return {
    url: `${llaves.servidor}/3/device/${token}`,
    cabeceras: {
      authorization: `bearer ${firma}`,
      'apns-topic': llaves.app,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + vigencia),
      'apns-collapse-id': `aviso-${resto.id}`,
      'content-type': 'application/json',
    },
    // `enlace`, `id` y `tipo` van fuera de `aps`, que es de Apple.
    cuerpo: Buffer.from(JSON.stringify({ aps: { alert: { title: titulo, body: texto }, sound: 'default' }, ...resto })),
  };
}
