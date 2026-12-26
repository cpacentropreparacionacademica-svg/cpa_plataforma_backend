import { Body, Controller, Delete, Get, HttpCode, Param, Put, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedOnly } from '../../common/decorators/authenticated-only.decorator';
import { AuthUser } from '../../common/types/auth-user.type';
import { OnboardingService } from './onboarding.service';

type Solicitud = Request & { user?: AuthUser };

/** Cada usuario ve y cambia solo su propio avance: basta con la sesión. */
@ApiTags('onboarding')
@ApiCookieAuth()
@AuthenticatedOnly()
@Controller('onboarding/tutoriales/progreso')
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @Get()
  listar(@Req() request: Solicitud) {
    return this.onboarding.listar(request.user?.idPersona);
  }

  @Put(':tutorialId')
  guardar(@Param('tutorialId') tutorialId: string, @Body() cuerpo: Record<string, unknown>, @Req() request: Solicitud) {
    return this.onboarding.guardar(request.user?.idPersona, tutorialId, cuerpo);
  }

  @Delete(':tutorialId')
  @HttpCode(204)
  async reiniciar(@Param('tutorialId') tutorialId: string, @Req() request: Solicitud): Promise<void> {
    await this.onboarding.reiniciar(request.user?.idPersona, tutorialId);
  }

  @Delete()
  @HttpCode(204)
  async reiniciarTodo(@Req() request: Solicitud): Promise<void> {
    await this.onboarding.reiniciar(request.user?.idPersona);
  }
}
