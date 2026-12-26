import request from 'supertest';
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  INestApplication,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { configureApplication } from './app.setup';

@Controller('prueba')
class PruebaController {
  @Get() leer() {
    return { data: { ok: true } };
  }
  @Post() guardar(@Body() _cuerpo: unknown) {
    return { data: { ok: true } };
  }
  @Get('401') sinSesion() {
    throw new UnauthorizedException();
  }
  @Get('403') sinPermiso() {
    throw new ForbiddenException();
  }
  @Get('429') demasiadas() {
    throw new HttpException('Demasiadas solicitudes.', 429);
  }
  @Get('500') falla() {
    throw new Error('Falla de prueba');
  }
}

describe('configuración HTTP: respuestas sin caché', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const modulo = await Test.createTestingModule({
      controllers: [PruebaController],
      providers: [{ provide: ConfigService, useValue: new ConfigService({ CORS_ORIGINS: 'https://app.example.com' }) }],
    }).compile();
    app = modulo.createNestApplication({ bodyParser: false, logger: false });
    configureApplication(app);
    await app.listen(0, '127.0.0.1');
  });
  afterAll(() => app.close());

  it.each([
    ['', 200],
    ['/401', 401],
    ['/403', 403],
    ['/no-existe', 404],
    ['/429', 429],
    ['/500', 500],
  ])('GET /api/prueba%s responde %i con no-store', async (ruta, estado) => {
    const respuesta = await request(app.getHttpServer()).get(`/api/prueba${ruta}`);
    expect(respuesta.status).toBe(estado);
    expect(respuesta.headers['cache-control']).toBe('no-store');
  });

  it('también lo llevan un cuerpo mal formado y un origen no autorizado', async () => {
    const malFormado = await request(app.getHttpServer())
      .post('/api/prueba')
      .set('Content-Type', 'application/json')
      .send('{');
    const ajeno = await request(app.getHttpServer()).get('/api/prueba').set('Origin', 'https://otro.example');
    expect([malFormado.status, ajeno.status]).toEqual([400, 403]);
    for (const respuesta of [malFormado, ajeno]) expect(respuesta.headers['cache-control']).toBe('no-store');
  });
});
