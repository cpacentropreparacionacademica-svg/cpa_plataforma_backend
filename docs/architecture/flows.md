# Flujos principales

## Login

1. Cliente llama `POST /api/auth/publicAuth/login`.
2. El backend valida email y contraseña.
3. Se crea una fila en `seguridad.sesion`.
4. Se genera un token opaco.
5. El hash del token se guarda en `metadata.sessionTokenHash`.
6. El token se devuelve en cookie HttpOnly y también en `sessionToken` para facilitar pruebas Postman.

## CRUD protegido

1. Cliente envía cookie `cpa_session` o header `X-Session-Token`.
2. `OpaqueSessionGuard` valida la sesión en PostgreSQL.
3. `PermissionGuard` valida permisos cuando la ruta heredada tenía permiso definido.
4. `CrudService` localiza el recurso en `resource-registry.ts`.
5. `CrudRepository` consulta columnas reales de PostgreSQL y ejecuta SQL parametrizado.

## Agenda

1. La sesión lee sus permisos y arma su alcance: el tutor solo lo suyo, coordinación a todos.
2. `MotorAgendaService` abre la transacción con idempotencia y toma el turno de la agenda.
3. Se valida horario, referencias, choques y tarifa. Se guarda todo o nada.
4. Los triggers derivan la ocupación, y `ex_agenda_ocupacion` rechaza cualquier choque que se haya escapado.
5. La operación queda anotada para poder deshacerla y el historial agrega su evento.

Detalle y punto de unión con contabilidad: `src/modules/agenda/README.md`.
