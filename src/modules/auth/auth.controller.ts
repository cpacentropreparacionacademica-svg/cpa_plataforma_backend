import { BadRequestException, Body, Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { AuthenticatedOnly, OwnAccount } from '../../common/decorators/authenticated-only.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthService } from './auth.service';
import { ActivateUserDto, ChangeOwnPasswordDto, ChangePasswordDto, LoginDto, RequestPasswordTokenDto, SignupDto } from './dto/auth.dto';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('publicAuth/login')
  login(@Body() body: LoginDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.auth.login(body, { ip: request.ip, userAgent: request.header('user-agent') }, response);
  }

  @Public()
  @Post('publicAuth/signup')
  signup(@Body() body: SignupDto) {
    return this.auth.signup(body);
  }

  @Public()
  @Post('publicAuth/change-password')
  changePassword(@Body() body: ChangePasswordDto) {
    return this.auth.changePassword(body);
  }

  @Public()
  @Post('publicAuth/activate-user')
  activateUser(@Body() body: ActivateUserDto) {
    return this.auth.activateUser(body);
  }

  @Public()
  @Post('publicAuth/request-new-password-token')
  requestNewPasswordToken(@Body() body: RequestPasswordTokenDto) {
    return this.auth.requestNewPasswordToken(body);
  }

  @OwnAccount()
  @Get('privateAuth/me')
  me(@Req() request: Request) {
    return this.auth.me(request.user?.idPersona);
  }

  @OwnAccount()
  @Post('privateAuth/me')
  mePost(@Req() request: Request) {
    return this.auth.me(request.user?.idPersona);
  }

  @AuthenticatedOnly()
  @Get('privateAuth/menu')
  menu(@Req() request: Request) {
    return this.auth.menu(request.user!.idPersona);
  }

  @OwnAccount()
  @Post('privateAuth/refresh-session')
  refreshSession(@Req() request: Request) {
    return this.auth.me(request.user?.idPersona);
  }

  @OwnAccount()
  @Post('privateAuth/refreshSession')
  refreshSessionAlias(@Req() request: Request) {
    return this.auth.me(request.user?.idPersona);
  }

  @OwnAccount()
  @Post('privateAuth/logout')
  logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.auth.logout(request.sessionToken, response);
  }

  @OwnAccount()
  @Post('privateAuth/change-password')
  changeOwnPassword(@Body() body: ChangeOwnPasswordDto, @Req() request: Request) {
    return this.auth.changeOwnPassword(request.user!, body);
  }

  @RequirePermission('SISTEMA.USUARIOS.RESET_PASSWORD')
  @Post('usuarios/:idPersona/clave-temporal')
  assignTemporaryPassword(@Param('idPersona') idPersona: string, @Req() request: Request) {
    if (!/^[1-9]\d{0,17}$/.test(idPersona)) throw new BadRequestException('El identificador del usuario no es válido.');
    return this.auth.assignTemporaryPassword(request.user!, idPersona);
  }
}
