import { createECDH } from 'crypto';

/**
 * Los servicios de aviso de los navegadores. El `endpoint` lo manda el navegador: fuera de esta lista
 * no se guarda ni se le envía nada, así no sirve para que el servidor alcance otra dirección.
 */
const EXACTOS = new Set(['fcm.googleapis.com', 'web.push.apple.com', 'updates.push.services.mozilla.com']);
const SUFIJOS = ['.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];
const LARGO_MAXIMO = 1000;

/** La dirección normalizada, o `null` si no es de un servicio conocido. */
export function endpointConocido(valor: string): string | null {
  if (valor.length > LARGO_MAXIMO || !URL.canParse(valor)) return null;
  const { protocol, hostname, port, username, password, hash, href } = new URL(valor);
  if (protocol !== 'https:' || port || username || password || hash || href.length > LARGO_MAXIMO) return null;
  return EXACTOS.has(hostname) || SUFIJOS.some((sufijo) => hostname.endsWith(sufijo)) ? href : null;
}

/** ¿Son las claves de una suscripción de verdad? Un punto fuera de la curva haría fallar cada envío. */
export function clavesValidas(p256dh: string, auth: string): boolean {
  const punto = Buffer.from(p256dh, 'base64url');
  if (punto.length !== 65 || Buffer.from(auth, 'base64url').length !== 16) return false;
  const curva = createECDH('prime256v1');
  curva.generateKeys();
  try {
    curva.computeSecret(punto);
    return true;
  } catch {
    return false;
  }
}
