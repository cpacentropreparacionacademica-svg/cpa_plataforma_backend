/**
 * Permisos que solo valen a través del rol de dirección (o de un superusuario). Aunque
 * alguien los agregue a otro rol o se los dé directamente a una persona, no surten efecto.
 * Lo aplican todas las consultas de permisos: `permission.service`, la sesión y el otorgamiento.
 */
export const SOLO_DIRECCION = ['CONTABILIDAD.PERIODO.REABRIR'];
export const ROLES_DIRECCION = ['DIRECCION'];
