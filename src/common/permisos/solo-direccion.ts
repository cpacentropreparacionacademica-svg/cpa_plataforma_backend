/**
 * Permisos que solo valen a través del rol de dirección (o de un superusuario). Aunque
 * alguien los agregue a otro rol o se los dé directamente a una persona, no surten efecto.
 * Lo aplican todas las consultas de permisos: `permission.service`, la sesión y el otorgamiento.
 */
export const SOLO_DIRECCION = [
  'CAJA.CIERRES.REABRIR',
  'CONTABILIDAD.CASTIGO.APROBAR',
  'CONTABILIDAD.CONCILIACION.REABRIR',
  'CONTABILIDAD.GESTION.REABRIR',
  'CONTABILIDAD.PERIODO.REABRIR',
];
export const ROLES_DIRECCION = ['DIRECCION'];

/**
 * Roles que alguien asigna y quita sin tener él mismo sus permisos: rol de quien asigna → rol
 * asignable. Decisión del dueño: dirección nombra al contador, pero no asienta. No alcanza a
 * uno mismo, ni a permisos sueltos, ni a lo que el rol contiene, ni a la clave o el correo de
 * esa cuenta. Lo aplica `grant-policy.service`.
 */
export const NOMBRAMIENTOS: Readonly<Record<string, readonly string[]>> = { DIRECCION: ['CONTADOR'] };
