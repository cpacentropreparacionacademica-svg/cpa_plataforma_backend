import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { AuthController } from './auth.controller';
import { AuthRepository } from './auth.repository';
import { AuthService } from './auth.service';
import { EquiposController } from './equipos/equipos.controller';
import { EquiposRepository } from './equipos/equipos.repository';
import { EquiposService } from './equipos/equipos.service';
import { LoginThrottleService } from './login-throttle.service';
import { SesionAbiertaService } from './sesion-abierta.service';

@Module({
  imports: [CommonModule],
  controllers: [AuthController, EquiposController],
  providers: [AuthRepository, AuthService, EquiposRepository, EquiposService, LoginThrottleService, SesionAbiertaService],
})
export class AuthModule {}
