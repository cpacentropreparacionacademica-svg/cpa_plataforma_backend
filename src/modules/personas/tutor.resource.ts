import type { ResourceConfig } from '../resource-registry';
import { PAGO_APLICADO } from './pago-tutor';

/** La ficha del tutor. `pago_por_hora` vacío: cobra el pago general de la fecha de cada clase. */
export const RECURSO_TUTOR: ResourceConfig = {
  key: 'persona_tutor',
  entity: 'persona_tutor',
  domainFolder: 'persona',
  routeModule: 'personas',
  routePath: 'tutor',
  schema: 'persona',
  tableName: 'persona_tutor',
  primaryKeys: ['id_tutor'],
  permissions: {
    create: 'PERSONAS.PERSONA_TUTOR.CREATE',
    read: 'PERSONAS.PERSONA_TUTOR.READ',
    update: 'PERSONAS.PERSONA_TUTOR.UPDATE',
  },
  personaJoin: { personaFkColumn: 'id_persona' },
  columnasCalculadas: PAGO_APLICADO,
};
