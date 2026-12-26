import { Module } from '@nestjs/common';
import { RegistroAuditoriaService } from './auditoria/registro-auditoria.service';
import { IdempotenciaService } from './idempotencia/idempotencia.service';
import { RequestContextMiddleware } from './middleware/request-context.middleware';
import { AlcanceTutorService } from './propiedad/alcance-tutor';
import { RecursoPropioService } from './propiedad/recurso-propio.service';
import { CrudRepository } from './repositories/crud.repository';
import { AttemptLimiterService } from './security/attempt-limiter.service';
import { PasswordHasherService } from './security/password-hasher.service';
import { OpaqueSessionService } from './services/opaque-session.service';
import { GrantPolicyService } from './services/grant-policy.service';
import { PermissionService } from './services/permission.service';
import { PersonaVisibleService } from './services/persona-visible.service';
import { RedisService } from './services/redis.service';
import { ResourceMetadataService } from './services/resource-metadata.service';

@Module({
  providers: [
    CrudRepository,
    IdempotenciaService,
    ResourceMetadataService,
    PermissionService,
    PersonaVisibleService,
    GrantPolicyService,
    OpaqueSessionService,
    RedisService,
    PasswordHasherService,
    AttemptLimiterService,
    RegistroAuditoriaService,
    AlcanceTutorService,
    RecursoPropioService,
    RequestContextMiddleware,
  ],
  exports: [
    CrudRepository,
    IdempotenciaService,
    ResourceMetadataService,
    PermissionService,
    PersonaVisibleService,
    GrantPolicyService,
    OpaqueSessionService,
    RedisService,
    PasswordHasherService,
    AttemptLimiterService,
    RegistroAuditoriaService,
    AlcanceTutorService,
    RecursoPropioService,
  ],
})
export class CommonModule {}
