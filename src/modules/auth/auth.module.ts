import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { AuthController } from './auth.controller';
import { AuthRepository } from './auth.repository';
import { AuthService } from './auth.service';
import { LoginThrottleService } from './login-throttle.service';

@Module({
  imports: [CommonModule],
  controllers: [AuthController],
  providers: [AuthRepository, AuthService, LoginThrottleService],
})
export class AuthModule {}
