# Redis en CPA Plataforma Backend

## Objetivo

Redis se usa de forma opcional y segura para una responsabilidad concreta:

1. **Rate limit distribuido**: evita que el límite de solicitudes dependa de la memoria de una sola instancia Node.

La sesión se guarda y se valida siempre en PostgreSQL (`seguridad.sesion`): desactivar a un usuario o cambiar su clave vale en la siguiente petición, sin esperar a que venza una caché.

## Variables de entorno

```env
REDIS_URL=redis://usuario:password@host:puerto
REDIS_KEY_PREFIX=cpa:backend
REDIS_CONNECT_TIMEOUT_MS=2000
RATE_LIMIT_WINDOW_MS=900000
RATE_LIMIT_MAX=600
```

## Comportamiento sin Redis

Si `REDIS_URL` está vacío:

- El backend arranca normalmente.
- El rate limit usa fallback local en memoria.
- Las sesiones se validan directamente contra PostgreSQL.
- `/health` responde 200 con `redis: "sin_usar"`.

## Comportamiento con Redis

Si `REDIS_URL` está configurado:

- El rate limit usa contadores Redis con TTL.
- Si Redis falla temporalmente, el backend continúa usando PostgreSQL y fallback en memoria para no tumbar producción.

## Render

En Render configura `REDIS_URL` como variable secreta del servicio web.

El archivo `render.yaml` ya declara:

```yaml
- key: REDIS_URL
  sync: false
- key: REDIS_KEY_PREFIX
  value: cpa:backend
```

## Validación rápida

```bash
yarn build
yarn test:smoke:all
```

Luego revisa:

```txt
GET /health
```

Debe responder `redis: "ok"` si `REDIS_URL` está bien configurado. Con `"caido"` la aplicación sigue atendiendo (200), con
los límites en memoria: hay que revisarlo, pero no la saca de servicio.
