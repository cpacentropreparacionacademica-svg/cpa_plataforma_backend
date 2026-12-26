import { RECURSOS_AGENDA } from './agenda/agenda.resources';
import { RECURSO_TUTOR } from './personas/tutor.resource';
import type { ResourceConfig } from './resource-registry';
import { RECURSO_TUTOR_ESTUDIANTE } from './servicios_educativos/tutor-estudiante.resource';

/** Recursos definidos junto a su dominio, para que el registro general no siga creciendo. */
export const RECURSOS_APARTE: ResourceConfig[] = [RECURSO_TUTOR, RECURSO_TUTOR_ESTUDIANTE, ...RECURSOS_AGENDA];
