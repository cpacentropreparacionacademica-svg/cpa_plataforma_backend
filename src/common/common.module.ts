import { Module } from '@nestjs/common';
import { RequestContextMiddleware } from './middleware/request-context.middleware';
import { CrudRepository } from './repositories/crud.repository';
import { AttemptLimiterService } from './security/attempt-limiter.service';
import { PasswordHasherService } from './security/password-hasher.service';
import { OpaqueSessionService } from './services/opaque-session.service';
import { GrantPolicyService } from './services/grant-policy.service';
import { PermissionService } from './services/permission.service';
import { RedisService } from './services/redis.service';
import { ResourceMetadataService } from './services/resource-metadata.service';

@Module({
  providers: [
    CrudRepository,
    ResourceMetadataService,
    PermissionService,
    GrantPolicyService,
    OpaqueSessionService,
    RedisService,
    PasswordHasherService,
    AttemptLimiterService,
    RequestContextMiddleware,
  ],
  exports: [
    CrudRepository,
    ResourceMetadataService,
    PermissionService,
    GrantPolicyService,
    OpaqueSessionService,
    RedisService,
    PasswordHasherService,
    AttemptLimiterService,
  ],
})
export class CommonModule {}
