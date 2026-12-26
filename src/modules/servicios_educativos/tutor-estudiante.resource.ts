import type { ResourceConfig } from '../resource-registry';

/**
 * Qué estudiantes tiene a cargo cada tutor. La administra coordinación; de aquí sale, junto
 * con las clases y cursos que ya dicta, quiénes son «sus» estudiantes.
 *
 * `vigente_hasta` es el primer día en que ya no vale: con la fecha de hoy, termina ahora.
 */
export const RECURSO_TUTOR_ESTUDIANTE: ResourceConfig = {
  key: 'tutor_estudiante',
  entity: 'tutor_estudiante',
  domainFolder: 'servicios_educativos',
  routeModule: 'servicios_educativos',
  routePath: 'tutor-estudiante',
  schema: 'servicios_educativos',
  tableName: 'tutor_estudiante',
  primaryKeys: ['id_tutor_estudiante'],
  permissions: {
    create: 'SERVICIOS_EDUCATIVOS.TUTOR_ESTUDIANTE.CREATE',
    read: 'SERVICIOS_EDUCATIVOS.TUTOR_ESTUDIANTE.READ',
    update: 'SERVICIOS_EDUCATIVOS.TUTOR_ESTUDIANTE.UPDATE',
  },
};
