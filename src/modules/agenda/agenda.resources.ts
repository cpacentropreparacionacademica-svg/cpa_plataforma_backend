import type { ResourceConfig } from '../resource-registry';

const recurso = (tabla: string, llave: string, permisosDe = tabla): ResourceConfig => {
  const permiso = `SERVICIOS_EDUCATIVOS.${permisosDe.toUpperCase()}`;
  return {
    key: tabla,
    entity: tabla,
    domainFolder: 'agenda',
    routeModule: 'servicios_educativos',
    routePath: tabla.replaceAll('_', '-'),
    schema: 'servicios_educativos',
    tableName: tabla,
    primaryKeys: [llave],
    permissions: { create: `${permiso}.CREATE`, read: `${permiso}.READ`, update: `${permiso}.UPDATE` },
  };
};

/**
 * Condiciones de la agenda que administración ajusta con las pantallas de catálogo: cada
 * cambio de precio o de regla es una fila nueva con su `vigente_desde`. Las citas ya guardadas
 * conservan su precio.
 */
export const RECURSOS_AGENDA: ResourceConfig[] = [
  recurso('agenda_regla', 'id_agenda_regla'),
  recurso('motivo_cancelacion', 'id_motivo_cancelacion'),
  recurso('motivo_rebaja', 'id_motivo_rebaja'),
  recurso('tarifa_clase', 'id_tarifa_clase'),
  // Quien fija lo que se cobra por hora fija también lo que se paga.
  recurso('pago_tutor_general', 'id_pago_tutor_general', 'tarifa_clase'),
];
