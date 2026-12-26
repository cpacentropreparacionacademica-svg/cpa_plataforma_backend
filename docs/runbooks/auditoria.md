# Auditoría

Cada cambio en una tabla de negocio queda en `seguridad.auditoria`, en la misma transacción. Se consulta en `GET /api/auditoria` con el permiso `AUDITORIA.VER`. La tabla solo crece: editarla, borrarla o vaciarla es un error. Vaciar una tabla de negocio (`TRUNCATE`) deja una fila `VACIAR`, sin el contenido borrado.

## Tabla nueva

En su migración: `SELECT seguridad.fn_auditar_tabla('esquema.tabla');`. Para no guardar el contenido de una columna: `seguridad.fn_auditar_tabla('esquema.tabla', ARRAY['columna'])`. Los campos cuyo nombre contiene `hash`, `password`, `token` o `secret` se excluyen siempre.

## Tamaño y retención

De una edición se guardan solo los campos que cambiaron. Para ver cuánto ocupa:

```sql
SELECT pg_size_pretty(pg_total_relation_size('seguridad.auditoria')), count(*), min(fecha) FROM seguridad.auditoria;
```

La retención es de 120 meses hasta que dirección decida otra cosa (`seguridad.auditoria_politica.meses_retencion`, mínimo 12). Nada se depura solo. Después de respaldar:

```sql
SELECT seguridad.fn_auditoria_depurar(now() - interval '121 months');
```

Rechaza cualquier fecha dentro de la retención y deja una fila `DEPURAR` con cuántas borró.

## Límite

Protege de la aplicación y de errores, no de quien administra la base: el dueño de las tablas puede quitar un trigger. Para eso hace falta que la API use un usuario de PostgreSQL que no sea el dueño.

## Migrar con la API en marcha

Una migración que cambia varias tablas toma antes todos los bloqueos: `SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['esquema.tabla'], 'SHARE ROW EXCLUSIVE');` (`ACCESS EXCLUSIVE` si altera columnas). Reintenta hasta 40 segundos y cede ante lo que esté en curso. Si no lo logra, la migración falla sin aplicar nada: repetirla con menos actividad.

## Permisos antiguos por revisar

La migración 051 anota con `PERMISO_SIN_TRADUCIR` los permisos antiguos, de roles personalizados o dados directamente a una persona, que abrirían datos personales o que no tienen un equivalente exacto (exportar, importar, desactivar, anular…). `detalle.permitido` en `false` indica que era una negación: antes no tenía efecto y ahora tampoco. Un superusuario decide si otorga o niega el equivalente:

```sql
SELECT tabla, registro, detalle FROM seguridad.auditoria WHERE accion = 'PERMISO_SIN_TRADUCIR';
```
