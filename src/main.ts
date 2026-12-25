import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApplication } from './app.setup';
import { getPositiveInteger } from './config/runtime-config.util';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule, { bufferLogs: true, bodyParser: false });
  const config = app.get(ConfigService);
  const swaggerEnabled = config.get<string>('SWAGGER_ENABLED', 'false') === 'true';

  configureApplication(app);
  app.enableShutdownHooks(['SIGINT', 'SIGTERM']);

  if (swaggerEnabled) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('CPA Plataforma API')
      .setDescription('API NestJS con PostgreSQL, sesiones opacas y controles de producción.')
      .setVersion('2.1.0')
      .addCookieAuth(config.get<string>('SESSION_COOKIE_NAME', 'cpa_session'))
      .addApiKey({ type: 'apiKey', name: 'X-Session-Token', in: 'header' }, 'opaque-session')
      .build();
    SwaggerModule.setup('docs/api', app, SwaggerModule.createDocument(app, swaggerConfig));
  }

  const port = getPositiveInteger(config, 'PORT', 3000);
  const host = config.get<string>('HOST', '0.0.0.0');
  const server = await app.listen(port, host);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 30000;
  logger.log(`CPA backend listening on ${host}:${port}`);
}

void bootstrap().catch((error: unknown) => {
  new Logger('Bootstrap').error('Application startup failed.', error instanceof Error ? error.stack : undefined);
  process.exitCode = 1;
});
