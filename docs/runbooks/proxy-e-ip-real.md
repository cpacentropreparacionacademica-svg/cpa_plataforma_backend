# IP real detrás de los proxies

El login se limita por cuenta + IP y las rutas públicas por IP. Si la API no ve la IP real, todas las personas comparten el mismo cupo.

```text
cliente → Tailscale Funnel → nginx → Traefik (Coolify) → API
```

Regla: **cada proxy sustituye `X-Forwarded-For` o confía solo en el proxy exacto que tiene delante.** Lo que escriba el cliente nunca debe llegar como si fuera cierto.

## 1. Tailscale Funnel

En modo HTTP; el modo TCP no informa la IP.

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:8081
```

Funnel sustituye `X-Forwarded-For` por la IP del cliente.

## 2. nginx

Escucha solo en loopback, para que únicamente Funnel pueda llegar.

```nginx
# Contexto http
limit_req_zone $binary_remote_addr zone=cpa_login:10m rate=30r/m;

server {
    listen 127.0.0.1:8081;
    server_name _;

    # La cabecera solo se acepta del proceso local de Tailscale.
    set_real_ip_from 127.0.0.1;
    set_real_ip_from ::1;
    real_ip_header X-Forwarded-For;
    real_ip_recursive off;

    # Archivos de hasta 5 MB más el formulario que los envuelve.
    client_max_body_size 6m;

    location = /api/auth/publicAuth/login {
        limit_req zone=cpa_login burst=20 nodelay;
        limit_req_status 429;
        include /etc/nginx/snippets/cpa-proxy.conf;
    }

    location / {
        include /etc/nginx/snippets/cpa-proxy.conf;
    }
}
```

`/etc/nginx/snippets/cpa-proxy.conf`:

```nginx
proxy_pass http://127.0.0.1:80;
proxy_http_version 1.1;
proxy_set_header Host cpaportal.example.com;   # dominio configurado en Coolify
# $remote_addr, no $proxy_add_x_forwarded_for: se sustituye, no se agrega.
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto https;
```

## 3. Traefik

En Coolify: Servers → servidor → Proxy → Configuration, dentro de `command:`.

```yaml
- '--entrypoints.http.forwardedHeaders.trustedIPs=<IP_DE_NGINX>/32'
- '--entrypoints.https.forwardedHeaders.trustedIPs=<IP_DE_NGINX>/32'
```

`<IP_DE_NGINX>` es la dirección con la que **Traefik ve** a nginx. Con nginx en el anfitrión y Traefik en Docker suele ser la puerta de enlace de la red del proxy:

```bash
docker network inspect coolify --format '{{(index .IPAM.Config 0).Gateway}}'
```

- No usar `forwardedHeaders.insecure=true` ni una red completa como `172.16.0.0/12`.
- Docker puede mostrar con esa misma puerta de enlace a otras conexiones que entren por los puertos publicados. Antes de confiar en ella, los puertos 80 y 443 de Traefik no deben ser alcanzables desde fuera del servidor más que a través de nginx (publicarlos en `127.0.0.1` o cerrarlos en el cortafuegos).

## 4. API

```env
TRUST_PROXY=2
RATE_LIMIT_MAX=600
PUBLIC_RATE_LIMIT_MAX=300
LOGIN_RATE_LIMIT_MAX=10
LOGIN_RATE_LIMIT_IP_MAX=30
```

`2` son los saltos de confianza: Traefik (la conexión) y nginx (la última dirección de la cabecera). La anterior es el cliente. `true` se rechaza en producción.

## Orden y comprobación

Mientras la API no vea la IP real, 30 claves equivocadas en 15 minutos, sumando a todas las personas, bloquean el ingreso de todas. Hasta completar los pasos 1 a 3, definir `LOGIN_RATE_LIMIT_IP_MAX=200`; el cupo de 10 por cuenta sigue vigente. Después, quitar la variable.

Aplicar nginx y Traefik, después `TRUST_PROXY`, y solo entonces abrir el acceso público.

1. Desde una red externa, entrar al sistema enviando además una cabecera inventada:

   ```bash
   curl -s https://<dominio>/api/auth/publicAuth/login -H 'X-Forwarded-For: 9.9.9.9' \
     -H 'Content-Type: application/json' -d '{"nombre_usuario":"<usuario>","password":"<clave>"}'
   ```

2. En la base, la última sesión debe tener la IP pública de esa red. Ni `9.9.9.9`, ni una dirección `172.x` o `127.x`:

   ```sql
   SELECT ip_acceso, timestamp_login FROM seguridad.sesion ORDER BY id_sesion DESC LIMIT 1;
   ```

3. El registro de la API avisa una vez si la cabecera trae una IP pública que `TRUST_PROXY` deja sin usar. No puede avisar si Traefik ya la descartó: por eso el paso 2 es obligatorio.

| `trustedIPs` de Traefik | `TRUST_PROXY` | IP que ve la API |
| --- | --- | --- |
| IP de nginx | `2` | la del cliente |
| sin configurar | `2` | la de nginx (cupo compartido) |
| IP de nginx | `1` o `false` | la de un proxy (cupo compartido) |
