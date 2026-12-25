import { isIP } from 'net';

/**
 * IP con la que se cuentan los límites de uso.
 *
 * Express ya la resolvió según TRUST_PROXY; aquí no se lee ninguna cabecera. Una IPv6 se
 * reduce a su /64, que es lo que recibe un solo cliente: contar la dirección completa
 * permitiría estrenar cupo cambiando los últimos bits.
 */
export function rateLimitIp(ip: string | null | undefined): string {
  const value = String(ip ?? '').trim().toLowerCase().replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) return mapped[1];
  if (isIP(value) !== 6) return isIP(value) ? value : 'unknown';

  const [head, tail] = value.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = value.includes('::') ? Math.max(0, 8 - left.length - right.length) : 0;
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** Redes privadas, loopback, enlace local y CGNAT (el rango que usa Tailscale). */
export function isPrivateIp(ip: string | null | undefined): boolean {
  const value = rateLimitIp(ip);
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(value)
    || /^(0:0:0:0|fc|fd|fe[89ab])/.test(value);
}
