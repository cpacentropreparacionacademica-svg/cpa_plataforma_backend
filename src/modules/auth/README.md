# Auth

Migración de autenticación a NestJS sin JWT.  
La sesión usa un token opaco guardado en cookie HttpOnly y validado contra `seguridad.sesion.metadata.sessionTokenHash`.

Rutas conservadas:

> `POST /api/auth/publicAuth/signup` existe por compatibilidad, pero queda bloqueada por defecto con `ENABLE_PUBLIC_SIGNUP=false`. El usuario inicial/de prueba se crea desde `docs/db/seed-de prueba-user.sql`.

- `POST /api/auth/publicAuth/login`
- `POST /api/auth/publicAuth/signup`
- `POST /api/auth/publicAuth/change-password`
- `POST /api/auth/publicAuth/activate-user`
- `POST /api/auth/publicAuth/request-new-password-token`
- `GET /api/auth/privateAuth/me`
- `POST /api/auth/privateAuth/logout`
- `POST /api/auth/publicAuth/login-equipo`
- `GET /api/auth/privateAuth/equipos`, `POST /api/auth/privateAuth/equipos`, `POST /api/auth/privateAuth/equipos/:id/quitar`
- `GET /api/auth/usuarios/:idPersona/equipos` (con `SISTEMA.USUARIOS.RESET_PASSWORD`)

## Equipos de confianza

Sirven para volver a entrar con el rostro. El teléfono guarda una credencial y la cambia por una sesión.

- `POST privateAuth/equipos {nombre}` → `{credencial, vence}`. Solo en los 10 minutos siguientes a escribir la clave; si no, `403 CLAVE_RECIENTE`. `vence` son `EQUIPO_CONFIANZA_DIAS` (30) desde la clave, y usarla no lo alarga.
- `POST publicAuth/login-equipo {credencial}` → lo mismo que el login, con una `credencial` nueva y sin `deviceToken` (el equipo ya tiene el suyo). Cualquier problema responde `401 EQUIPO_NO_VALIDO`; con demasiados intentos, `429`, igual que el login.
- **La credencial cambia en cada uso.** La anterior vale 2 minutos, por si la respuesta se perdió o hubo dos usos a la vez: cada repetición recibe la suya y sirve cualquiera. Presentar después una ya usada revoca el equipo y cierra sus sesiones.
- Cambiar la clave, recibir una temporal o quedar inactivo revoca todos los equipos: lo hace la base (migración 110). Cerrar sesión no.
- La base guarda solo huellas, y la auditoría ni eso.
- La sesión nueva conserva la huella del equipo (`deviceTokenHash`), así que sus avisos siguen siendo los mismos.
