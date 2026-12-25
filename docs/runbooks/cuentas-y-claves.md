# Cuentas y claves

## Primer acceso de una instalación nueva

Las cuentas que siembran las migraciones nacen bloqueadas: no tienen ninguna clave válida.

1. Definir `BOOTSTRAP_ADMIN_USERNAME` (una cuenta con marca de superusuario) y `BOOTSTRAP_ADMIN_PASSWORD` (12 caracteres o más) en el gestor de variables del despliegue.
2. Arrancar. El registro dice «Primer acceso habilitado».
3. Entrar. El sistema obliga a cambiar la clave.
4. Quitar las dos variables. Si quedan puestas no hacen nada: solo actúan cuando ningún superusuario activo tiene clave.

## Asignar una clave temporal

`POST /api/auth/usuarios/:idPersona/clave-temporal`, con el permiso `SISTEMA.USUARIOS.RESET_PASSWORD`. La respuesta muestra la clave una sola vez, cierra las sesiones de esa persona y la obliga a cambiarla. No se puede asignar a la propia cuenta, a un superusuario sin serlo, ni a quien tenga permisos que uno no tiene.

## Antes de aplicar la migración 029 en un entorno en marcha

La migración bloquea solo las cuentas que **aún** usan una clave inicial publicada en el repositorio; compara el hash exacto. Para saber si hay alguna con hash antiguo:

```bash
node scripts/rotate-legacy-credentials.js --list
```

Si aparece una cuenta en uso, rotarla antes. Si ya quedó bloqueada, el mismo script la recupera:

```bash
ROTATE_USERNAME=<usuario> ROTATE_PASSWORD='<clave nueva>' node scripts/rotate-legacy-credentials.js
```

## Qué cierra una sesión

La base de datos cierra las sesiones de una persona cuando cambia su clave o su usuario deja de estar activo, venga el cambio de la API, de un script o de SQL directo. Desactivar solo la ficha de persona (`persona.persona`) no quita el acceso: hay que desactivar el usuario (`persona.persona_usuario`).
