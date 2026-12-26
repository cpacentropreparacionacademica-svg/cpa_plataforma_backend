import compression, { filter as compressionFilter } from 'compression';
import cookieParser from 'cookie-parser';
import { json, NextFunction, Request, Response, urlencoded } from 'express';
import helmet from 'helmet';
import { ForbiddenException, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { errorDeValidacion } from './common/errors/error-validacion';
import { ResponseEnvelopeInterceptor } from './common/interceptors/response-envelope.interceptor';
import { parseCorsOrigins } from './config/environment.schema';
import { getTrustProxy } from './config/runtime-config.util';

/**
 * Configuración HTTP de la aplicación. Vive fuera de `main.ts` para que las pruebas
 * levanten exactamente lo mismo que producción. Crear la app con `bodyParser: false`.
 */
export function configureApplication(app: INestApplication): void {
  const config = app.get(ConfigService);
  const expressApplication = app.getHttpAdapter().getInstance();
  const swaggerEnabled = config.get<string>('SWAGGER_ENABLED', 'false') === 'true';

  expressApplication.disable('x-powered-by');
  expressApplication.set('trust proxy', getTrustProxy(config));
  app.setGlobalPrefix(config.get<string>('API_PREFIX', 'api'));
  // Va primero para que lo lleven también los errores, el cuerpo rechazado y las descargas.
  app.use(sinCache);
  app.use(json({ limit: config.get<string>('JSON_BODY_LIMIT', '1mb'), strict: true }));
  app.use(urlencoded({ extended: false, limit: config.get<string>('URL_ENCODED_BODY_LIMIT', '256kb') }));
  app.use(cookieParser());
  app.use(
    helmet({
      contentSecurityPolicy: swaggerEnabled ? false : undefined,
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );
  app.use(
    compression({
      level: 4,
      threshold: 1024,
      filter: (request, response) =>
        request.headers['x-no-compression'] ? false : compressionFilter(request, response),
    }),
  );

  const allowedOrigins = new Set(parseCorsOrigins(config.get<string>('CORS_ORIGINS', '')));
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      return callback(new ForbiddenException('Origen no autorizado.'), false);
    },
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'X-Session-Token', 'Idempotency-Key'],
    exposedHeaders: [
      'X-Request-Id',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'Retry-After',
      'Idempotency-Replayed',
    ],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    maxAge: 600,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      stopAtFirstError: false,
      validationError: { target: false, value: false },
      exceptionFactory: errorDeValidacion,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  // Sin ClassSerializerInterceptor: las respuestas son objetos simples y copiarlas campo por campo
  // costaba más que la consulta en listas grandes. Lo sensible lo quita ResponseEnvelopeInterceptor.
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
}

/** Nada de lo que responde la API se guarda en el equipo ni en servidores intermedios. */
function sinCache(_request: Request, response: Response, next: NextFunction): void {
  response.setHeader('Cache-Control', 'no-store');
  next();
}
