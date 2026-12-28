import { createHash, createSign, generateKeyPairSync, randomBytes } from 'crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

export const SITIO = { WEBAUTHN_ORIGEN: 'http://localhost:5173', WEBAUTHN_RP_ID: 'localhost' };

/** Con qué se aparta de un celular en regla. */
export interface Trampa {
  origen?: string;
  rpId?: string;
  /** Tocó la pantalla, pero no puso su huella. */
  sinVerificar?: boolean;
  contador?: number;
  tipo?: string;
}

const sha = (dato: Buffer | string) => createHash('sha256').update(dato).digest();
const b64 = (dato: Buffer | Uint8Array) => Buffer.from(dato).toString('base64url');

/** Un celular con su lector: guarda una llave P-256 y firma como lo hace el navegador. */
export function celular() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const id = randomBytes(32);
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(x, 'base64url'))],
      [-3, new Uint8Array(Buffer.from(y, 'base64url'))],
    ]),
  );
  const cliente = (tipo: string, challenge: string, { origen = SITIO.WEBAUTHN_ORIGEN }: Trampa) =>
    Buffer.from(JSON.stringify({ type: tipo, challenge, origin: origen, crossOrigin: false }));
  const datos = (nueva: boolean, { rpId = SITIO.WEBAUTHN_RP_ID, sinVerificar = false, contador = 0 }: Trampa) => {
    const cuenta = Buffer.alloc(4);
    cuenta.writeUInt32BE(contador);
    const marcas = 0x01 | (sinVerificar ? 0 : 0x04) | (nueva ? 0x40 : 0);
    const largo = Buffer.from([0, id.length]);
    const llave = nueva ? [Buffer.alloc(16), largo, id, Buffer.from(cose)] : [];
    return Buffer.concat([sha(rpId), Buffer.from([marcas]), cuenta, ...llave]);
  };
  const comun = { id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {} };
  return {
    id: b64(id),
    crear(challenge: string, trampa: Trampa = {}) {
      const objeto = new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', new Uint8Array(datos(true, trampa))],
      ]);
      return {
        ...comun,
        response: {
          clientDataJSON: b64(cliente(trampa.tipo ?? 'webauthn.create', challenge, trampa)),
          attestationObject: b64(isoCBOR.encode(objeto as never)),
          transports: ['internal'],
        },
      };
    },
    firmar(challenge: string, trampa: Trampa = {}) {
      const clientDataJSON = cliente(trampa.tipo ?? 'webauthn.get', challenge, trampa);
      const authenticatorData = datos(false, trampa);
      const signature = createSign('sha256')
        .update(Buffer.concat([authenticatorData, sha(clientDataJSON)]))
        .sign(privateKey);
      return {
        ...comun,
        response: {
          clientDataJSON: b64(clientDataJSON),
          authenticatorData: b64(authenticatorData),
          signature: b64(signature),
        },
      };
    },
  };
}
export type Celular = ReturnType<typeof celular>;
