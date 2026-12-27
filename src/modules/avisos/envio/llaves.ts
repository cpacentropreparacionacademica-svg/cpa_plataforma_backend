import { createECDH, createPrivateKey, KeyObject } from 'crypto';

/** Con qué se firma cada canal. `null`: faltan variables o no valen, y ese canal queda apagado. */
export interface LlavesWeb {
  publica: string;
  privada: KeyObject;
  contacto: string;
}
export interface LlavesIos {
  privada: KeyObject;
  idLlave: string;
  idEquipo: string;
  app: string;
  servidor: string;
}
type Leer = (nombre: string) => string;

const SERVIDORES_IOS: Record<string, string> = {
  produccion: 'https://api.push.apple.com',
  pruebas: 'https://api.sandbox.push.apple.com',
};

export function llavesWeb(leer: Leer): LlavesWeb | null {
  const [publica, privada, contacto] = ['AVISOS_WEB_PUBLICA', 'AVISOS_WEB_PRIVADA', 'AVISOS_WEB_CONTACTO'].map(leer);
  if (!publica || !privada || !contacto) return null;
  if (new URL(contacto).protocol !== 'https:') throw new Error('AVISOS_WEB_CONTACTO debe ser una dirección https.');
  const punto = Buffer.from(publica, 'base64url');
  const secreto = Buffer.from(privada, 'base64url');
  if (secreto.length !== 32) throw new Error('AVISOS_WEB_PRIVADA no es una llave de avisos web.');
  const curva = createECDH('prime256v1');
  curva.setPrivateKey(secreto);
  if (!curva.getPublicKey().equals(punto)) throw new Error('Las dos llaves de avisos web no son pareja.');
  const jwk = {
    ...{ kty: 'EC', crv: 'P-256', d: secreto.toString('base64url') },
    ...{ x: punto.subarray(1, 33).toString('base64url'), y: punto.subarray(33).toString('base64url') },
  };
  return { publica: punto.toString('base64url'), privada: createPrivateKey({ key: jwk, format: 'jwk' }), contacto };
}

export function llavesIos(leer: Leer): LlavesIos | null {
  const [llave, idLlave, idEquipo, app] = ['APNS_LLAVE', 'APNS_ID_LLAVE', 'APNS_ID_EQUIPO', 'APNS_APP'].map(leer);
  if (!llave || !idLlave || !idEquipo || !app) return null;
  const servidor = SERVIDORES_IOS[leer('APNS_ENTORNO') || 'produccion'];
  if (!servidor) throw new Error('APNS_ENTORNO debe ser produccion o pruebas.');
  // En un panel de variables el archivo .p8 suele quedar en un renglón, con los saltos escritos «\n».
  const privada = createPrivateKey(llave.replace(/\\n/g, '\n'));
  if (privada.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('APNS_LLAVE no es una llave de APNs.');
  return { privada, idLlave, idEquipo, app, servidor };
}
