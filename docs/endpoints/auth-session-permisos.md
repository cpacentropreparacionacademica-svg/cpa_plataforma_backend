# Auth session: permisos reales en respuesta de sesión

El backend devuelve permisos reales en la respuesta de sesión para que el frontend no use matrices simuladas.

## Endpoints

```http
POST /api/auth/publicAuth/login
GET  /api/auth/privateAuth/me
POST /api/auth/privateAuth/me
POST /api/auth/privateAuth/refresh-session
POST /api/auth/privateAuth/refreshSession
```

`GET /api/auth/privateAuth/menu` devuelve lo que la persona puede usar, por áreas, con sus roles, su ficha de tutor o empleado (`ficha`) y la pantalla de inicio.

## Equipos de confianza

```http
POST /api/auth/privateAuth/equipos              {nombre} → {credencial, vence}
GET  /api/auth/privateAuth/equipos
POST /api/auth/privateAuth/equipos/:id/quitar
POST /api/auth/publicAuth/login-equipo          {credencial} → lo del login, más {credencial}
GET  /api/auth/usuarios/:idPersona/equipos      SISTEMA.USUARIOS.RESET_PASSWORD

POST /api/auth/privateAuth/equipos/llave/opciones
POST /api/auth/privateAuth/equipos/llave          {nombre, respuesta} → {credencial, vence}
POST /api/auth/privateAuth/equipos/llave/renovar  {credencial} → {vence}
POST /api/auth/publicAuth/login-llave/opciones
POST /api/auth/publicAuth/login-llave             {respuesta} → lo del login
```

La app guarda `credencial` en el llavero, tras el rostro, y la reemplaza por la que recibe en cada ingreso. Con `401 EQUIPO_NO_VALIDO` la borra y pide la contraseña; con otro error la conserva. Detalle en `src/modules/auth/README.md`.

## Campos relevantes

```json
{
  "success": true,
  "data": {
    "user": {},
    "sessionToken": "opaque-token",
    "tokenType": "Opaque",
    "roles": [],
    "roles_usuario": [],
    "permissions": [],
    "permisos": [],
    "permissionCodes": [],
    "codigosPermiso": []
  }
}
```

`permissions` y `permisos` son alias del mismo arreglo. `permissionCodes` y `codigosPermiso` son alias de códigos planos para validaciones rápidas en frontend.

Cada permiso incluye:

```json
{
  "id_permiso": "1",
  "idPermiso": "1",
  "codigo": "SISTEMA.PERMISOS.VER",
  "codigoPermiso": "SISTEMA.PERMISOS.VER",
  "descripcion": "Ver permisos",
  "modulo": "SISTEMA",
  "fuente": "ROL"
}
```

Para super usuarios, el backend devuelve todos los permisos activos con fuente `SUPER_USUARIO`.
