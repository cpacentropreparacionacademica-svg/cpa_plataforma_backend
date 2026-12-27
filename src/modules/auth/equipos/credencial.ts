import { generateOpaqueToken, sha256 } from '../../../common/utils/crypto.util';

/**
 * `<selector>.<secreto>`. El selector no cambia y reconoce al equipo aunque la credencial sea vieja;
 * el secreto se renueva en cada uso. Los dos son al azar y de los dos se guarda solo la huella.
 */
const FORMA = /^([\w-]{32})\.([\w-]{64})$/;

export interface CredencialLeida {
  selector: string;
  selectorHash: string;
  hash: string;
}

export function leerCredencial(credencial: string): CredencialLeida | null {
  const partes = FORMA.exec(credencial);
  return partes ? { selector: partes[1], selectorHash: sha256(partes[1]), hash: sha256(credencial) } : null;
}

/** Sin selector, la primera de un equipo; con él, la que sigue. */
export function nuevaCredencial(selector = generateOpaqueToken(24)): { credencial: string } & CredencialLeida {
  const credencial = `${selector}.${generateOpaqueToken(48)}`;
  return { credencial, selector, selectorHash: sha256(selector), hash: sha256(credencial) };
}
