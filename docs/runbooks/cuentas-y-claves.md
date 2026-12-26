# Cuentas y claves

## Primer acceso de una instalación nueva

Las cuentas que siembran las migraciones nacen bloqueadas: no tienen ninguna clave válida.

1. Definir `BOOTSTRAP_ADMIN_USERNAME` (una cuenta con marca de superusuario) y `BOOTSTRAP_ADMIN_PASSWORD` (12 caracteres o más) en el gestor de variables del despliegue.
2. Arrancar. El registro dice «Primer acceso habilitado».
3. Entrar. El sistema obliga a cambiar la clave.
4. Quitar las dos variables. Si quedan puestas no hacen nada: solo actúan cuando ningún superusuario activo tiene una clave que sirva para entrar (una clave inicial publicada no sirve).

## Dar acceso a alguien

`POST /api/personas/acceso` sobre la ficha que ya existe (tutor, empleado o persona). Genera una clave temporal que se muestra una sola vez y que hay que cambiar al entrar. Los roles que se ofrecen son los de clase `OPERATIVO`; los `HEREDADO` se conservan para quien ya los tiene.

## Asignar una clave temporal

`POST /api/auth/usuarios/:idPersona/clave-temporal`, con el permiso `SISTEMA.USUARIOS.RESET_PASSWORD`. La respuesta muestra la clave una sola vez, cierra las sesiones de esa persona y la obliga a cambiarla. No se puede asignar a la propia cuenta, a un superusuario sin serlo, ni a quien tenga permisos que uno no tiene.

Necesita un frontend con pantalla de cambio de clave: sin ella, quien recibe una clave temporal entra pero no puede usar nada. Hasta entonces, usar `scripts/rotate-legacy-credentials.js`.

## Antes de aplicar la migración 029 en un entorno en marcha

La migración bloquea las cuentas que **aún** tienen el hash de una clave inicial publicada en el repositorio. La API, además, rechaza esas claves al entrar, también en las cuentas que ya las usaron alguna vez y cuyo hash cambió. Esta lista incluye los dos casos:

```bash
node scripts/rotate-legacy-credentials.js --list
```

Si aparece una cuenta en uso, rotarla **antes** de desplegar: después no podrá entrar. Se puede ejecutar con esta versión del código contra la base anterior. Si ya quedó bloqueada, el mismo script la recupera:

```bash
ROTATE_USERNAME=<usuario> ROTATE_PASSWORD='<clave nueva>' node scripts/rotate-legacy-credentials.js
```

## Quién puede dar acceso

- La marca de superusuario, y cualquier cambio en una cuenta que la tiene, son solo de otro superusuario.
- Un rol o un permiso solo lo asigna quien ya posee todo lo que concede. Administración y Dirección dan los roles de administración, coordinación, tutor y cajero; el de contador lo da un superusuario o administración general; el de dirección, un superusuario u otra persona de dirección.
- Quitar roles, desactivar, dar una clave temporal o cambiar el correo de alguien exige tener al menos sus permisos.
- El catálogo está en `src/common/permisos/`. Cambiar un rol es editarlo ahí y escribir la migración equivalente: una prueba compara los dos.

## Correo y usuario repetidos

Se entra con el usuario o con el correo, así que ninguno puede repetirse entre cuentas (migración 053). Una persona sin usuario sí puede compartir correo, por ejemplo un padre con su hijo. Los repetidos anteriores no se tocan; la migración los avisa por identificador. Para listarlos:

```sql
SELECT dato, array_agg(DISTINCT id_persona) FROM (
  SELECT u.id_persona, persona.fn_dato_de_acceso(p.email) AS dato FROM persona.persona_usuario u JOIN persona.persona p USING (id_persona)
  UNION SELECT id_persona, persona.fn_dato_de_acceso(nombre_usuario) FROM persona.persona_usuario) d
WHERE dato IS NOT NULL GROUP BY dato HAVING count(DISTINCT id_persona) > 1;
```

## Qué cierra una sesión

La base de datos cierra las sesiones de una persona cuando cambia su clave o su usuario deja de estar activo, venga el cambio de la API, de un script o de SQL directo. Desactivar solo la ficha de persona (`persona.persona`) no quita el acceso: hay que desactivar el usuario (`persona.persona_usuario`).
