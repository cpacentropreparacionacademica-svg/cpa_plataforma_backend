# DOCUMENTO QUE DEBES PASAR AL FRONTEND

Este es el documento principal que debe recibir el equipo/frontend:

**`docs/frontend/FRONTEND_CONTRATO_CPA_ULTRA_DETALLADO.md`**

Ese documento contiene el contrato completo para implementar:

- login por usuario o email;
- tabla editable de parte de clases pasadas;
- endpoint inteligente de venta de clase;
- catálogos para selects;
- configuración de cuentas contables;
- endpoint correcto de aulas;
- normalización de respuestas;
- batch genérico;
- validaciones frontend;
- errores esperados;
- flujo de despliegue y pruebas.

## Corrección urgente del error actual

El frontend está intentando cargar:

```http
GET /api/infraestructura/aula
```

En el backend original solo existía:

```http
GET /api/infraestructura/espacio?tipo=AULA
```

Este patch agrega alias compatible:

```http
GET /api/infraestructura/aula
GET /api/infraestructura/aula/:id_espacio
POST /api/infraestructura/aula
POST /api/infraestructura/aula/batch
PATCH /api/infraestructura/aula/:id_espacio
PATCH /api/infraestructura/aula/batch
```

Internamente `aula` apunta a la tabla real:

```sql
infraestructura.espacio
```

con filtro forzado:

```txt
tipo = AULA
```

Por tanto, el frontend puede seguir usando `infraestructura/aula` sin romper.



## Credenciales base reales para frontend

El login debe aceptar correo o nombre de usuario. Para producción base usa estos valores:

| Persona | Email principal | Usuario alternativo | Password provisional | Rol |
|---|---|---|---|---|
| Pablo Arauz Caballero | `pablo.admin@cpa.com` | `pablo.admin` | la entrega quien administra | Super admin |
| Maria Sonia Caballero | `maria.contador@cpa.com` | `maria.contador` | la entrega quien administra | Contador |
| Katia Caballero Ardaya | `katia.admin@cpa.com` | `katia.admin` | la entrega quien administra | Super admin |

Formato oficial de correo interno: `nombre.usuario@cpa.com`.

## Manual adicional por patch venta-clase/lifecycle/apertura

```txt
docs/frontend/MANUAL_CAMBIOS_FRONTEND_VENTA_CLASE_LIFECYCLE_APERTURA.md
```

## Actualización importante: borradores y archivos

También revisar:

```txt
docs/endpoints/borradores-y-archivos.md
```

Nuevos recursos para frontend:

```http
/api/administracion/registro-borrador
/api/contabilidad/archivo
/api/contabilidad/archivo-transaccion
/api/contabilidad/archivo-transaccion/registrar
```

## Añadido para reportería contable

Pásale también al frontend:

```txt
docs/endpoints/reporteria-contable-powerbi.md
```

Endpoint oficial:

```http
GET /api/reporteria/contabilidad/powerbi-movimientos?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&fechaCorte=YYYY-MM-DD
```

Este endpoint devuelve `metadata.cuentasEfectivo` con efectivo, QR y equivalentes al disponible. El frontend debe usar esta metadata para Flujo de Caja y no debe hardcodear cuentas.
