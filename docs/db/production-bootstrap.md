# Bootstrap de producción CPA Plataforma

Este backend incluye seeds productivos para:

1. **Contabilidad** desde `plan_cuentas_ultradetallado_bolivia_servicios_educativos_tienda.json`.
   - 89 grupos de cuenta.
   - 727 cuentas contables.
   - 16 centros de costo.
   - 12 conceptos de costo.

2. **Seguridad/RBAC y entidades base** desde `seed_rbac_roles_permisos_entidades_base_cpa.json`.
   - 17 roles, incluyendo alias `CONTADOR`.
   - 489 permisos consolidados entre RBAC funcional y compatibilidad NestJS.
   - Usuarios productivos iniciales Pablo y Maria.
   - Sucursales, edificios, espacios, tienda, departamentos, posiciones, KPI, unidades educativas, proveedores y clases de título base.

## Ejecutar desde cero

```bash
yarn db:migrate:prod:fresh
```

## Ejecutar sin borrar datos

```bash
yarn db:migrate:prod
```

## Usuarios iniciales

### Pablo Arauz Caballero

- Usuario: `pablo.admin`
- Email: `pablo.admin@cpa.com`. También puede iniciar sesión con `pablo.admin`.
- Password temporal: la entrega quien administra
- Roles: `SUPER_ADMIN`, `ADMIN_GENERAL`
- Super usuario: `true`

### Maria Sonia Caballero

- Usuario: `maria.contador`
- Email: `maria.contador@cpa.com`. También puede iniciar sesión con `maria.contador`.
- Password temporal: la entrega quien administra
- Roles: `CONTADOR_GENERAL`, `CONTADOR`
- Super usuario: `false`

> Las tres cuentas nacen bloqueadas. El primer acceso se habilita con `BOOTSTRAP_ADMIN_USERNAME` y `BOOTSTRAP_ADMIN_PASSWORD`; las demás reciben una clave temporal desde el sistema. Ver `docs/runbooks/cuentas-y-claves.md`.


## Usuario adicional agregado

- Nombre: Katia Caballero Ardaya
- Usuario: `katia.admin`
- Password provisional: la entrega quien administra
- Rol: Super admin / administrador general
- Email: `katia.admin@cpa.com`. También puede iniciar sesión con `katia.admin`.
