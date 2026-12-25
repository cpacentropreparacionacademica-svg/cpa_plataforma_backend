import { BadRequestException } from '@nestjs/common';
import { randomInt } from 'crypto';
import { sha256 } from '../utils/crypto.util';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * SHA-256 de las claves iniciales que las primeras migraciones publicaron. Nadie puede
 * volver a usarlas ni entrar con ellas. `scripts/seed-security.js` tiene la misma lista y
 * una prueba comprueba que coinciden.
 */
export const RETIRED_PASSWORD_HASHES: ReadonlySet<string> = new Set([
  '89e5c3c5101fe178aace4586f09da37648ac3b21bd57135ca3e99b6ace9cfd63',
  'a531e5f8d7ae8b3b6649c76d729621e879d4eb4c3b4b57b0a4f61b35bdba4b6e',
  '6e97d5a01ae1afc34261511da5d51b7a94016be1f70d547680fee6f3ff48edc6',
  'e720b546415d9adc8dc7d64ad81b77a772d293d512aaa961a7d1c7f0f1908c0d',
]);

export function isRetiredPassword(password: string): boolean {
  return RETIRED_PASSWORD_HASHES.has(sha256(password));
}

/** Política mínima, común a toda alta o cambio de clave. */
export function assertPasswordPolicy(password: string, username?: string | null): void {
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    throw new BadRequestException(
      `La clave debe tener entre ${PASSWORD_MIN_LENGTH} y ${PASSWORD_MAX_LENGTH} caracteres.`,
    );
  }
  if (new Set(password.toLowerCase()).size < 5) {
    throw new BadRequestException('La clave es demasiado repetitiva. Combina más caracteres distintos.');
  }
  const normalizedUsername = String(username ?? '')
    .trim()
    .toLowerCase();
  if (normalizedUsername.length >= 4 && password.toLowerCase().includes(normalizedUsername)) {
    throw new BadRequestException('La clave no puede contener el nombre de usuario.');
  }
  if (isRetiredPassword(password)) {
    throw new BadRequestException('Esa clave fue dada de baja por seguridad. Elige otra.');
  }
}

/** Sin caracteres que se confundan al dictarla o copiarla a mano: 0/O, 1/l/I. */
const TEMPORARY_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Clave temporal de 16 caracteres en grupos de 4 (unos 92 bits). */
export function generateTemporaryPassword(): string {
  const group = () =>
    Array.from({ length: 4 }, () => TEMPORARY_ALPHABET[randomInt(TEMPORARY_ALPHABET.length)]).join('');
  return [group(), group(), group(), group()].join('-');
}
