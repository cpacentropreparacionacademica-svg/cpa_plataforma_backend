import { createECDH, generateKeyPairSync, randomBytes } from 'crypto';

/** Un navegador que aceptó los avisos. Claves al azar en cada ejecución. */
export function navegador(endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString('hex')}`) {
  const curva = createECDH('prime256v1');
  curva.generateKeys();
  const claves = { p256dh: curva.getPublicKey('base64url') as string, auth: randomBytes(16).toString('base64url') };
  /** `alta` es lo que envía al registrarse. */
  return { curva, endpoint, ...claves, alta: { canal: 'WEB', endpoint, ...claves, nombre: 'Chrome' } };
}

/** Llaves propias de la ejecución, con la del iPhone en un solo renglón como queda en un panel. */
export function variablesDePrueba(): Record<string, string> {
  const curva = createECDH('prime256v1');
  curva.generateKeys();
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    AVISOS_WEB_PUBLICA: curva.getPublicKey('base64url') as string,
    AVISOS_WEB_PRIVADA: Buffer.from(curva.getPrivateKey('hex').padStart(64, '0'), 'hex').toString('base64url'),
    AVISOS_WEB_CONTACTO: 'https://cpa.example',
    APNS_LLAVE: pem.trim().replace(/\n/g, '\\n'),
    ...{ APNS_ID_LLAVE: 'LLAVEPRUEBA', APNS_ID_EQUIPO: 'EQUIPOPRUEBA', APNS_APP: 'app.de.prueba' },
  };
}
