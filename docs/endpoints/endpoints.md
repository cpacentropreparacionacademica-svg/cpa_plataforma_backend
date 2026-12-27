# Endpoints migrados a NestJS
## Autenticación privada
El sistema es privado. El usuario inicial de prueba se crea por seed interno, no por endpoint público.
```bash
yarn db:seed:official
```
El seed toma las credenciales desde `.env`:
```env
TEST_USER_EMAIL=pablo.admin@cpa.com
TEST_USER_USERNAME=pablo.admin
TEST_USER_PASSWORD=<tu-clave>
# También acepta los alias del prompt:
Email=pablo.admin@cpa.com
Usuario=pablo.admin
Password=<tu-clave>
```
Login:
```http
POST /api/auth/publicAuth/login
Content-Type: application/json

{
  "email": "pablo.admin@cpa.com",
  "password": "<tu-clave>"
}
```
Usa `data.sessionToken` en el header:
```http
X-Session-Token: <sessionToken>
```
`POST /api/auth/publicAuth/signup` existe solo por compatibilidad y queda bloqueado por defecto con `ENABLE_PUBLIC_SIGNUP=false`.
## Smoke test E2E
El smoke test funcional ejecuta seed, hace login con el admin oficial y recorre todos los recursos registrados con `GET list`, `GET by id`, `POST`, `PUT` y `PATCH`.
```bash
npm run test:smoke
```
## Matriz de endpoints CRUD
| Método | Ruta | Tabla | PK | Permisos heredados |
|---|---|---|---|---|
| GET | `/api/administracion/departamento` | `administracion.departamento` | `-` | create: ADMINISTRACION.DEPARTAMENTO.CREATE, read: ADMINISTRACION.DEPARTAMENTO.READ, update: ADMINISTRACION.DEPARTAMENTO.UPDATE |
| GET | `/api/administracion/departamento/:id_departamento` | `administracion.departamento` | `id_departamento` | create: ADMINISTRACION.DEPARTAMENTO.CREATE, read: ADMINISTRACION.DEPARTAMENTO.READ, update: ADMINISTRACION.DEPARTAMENTO.UPDATE |
| POST | `/api/administracion/departamento` | `administracion.departamento` | `-` | create: ADMINISTRACION.DEPARTAMENTO.CREATE, read: ADMINISTRACION.DEPARTAMENTO.READ, update: ADMINISTRACION.DEPARTAMENTO.UPDATE |
| PUT/PATCH | `/api/administracion/departamento/:id_departamento` | `administracion.departamento` | `id_departamento` | create: ADMINISTRACION.DEPARTAMENTO.CREATE, read: ADMINISTRACION.DEPARTAMENTO.READ, update: ADMINISTRACION.DEPARTAMENTO.UPDATE |
| GET | `/api/administracion/empleado` | `administracion.empleado` | `-` | create: ADMINISTRACION.EMPLEADO.CREATE, read: ADMINISTRACION.EMPLEADO.READ, update: ADMINISTRACION.EMPLEADO.UPDATE |
| GET | `/api/administracion/empleado/:id_empleado` | `administracion.empleado` | `id_empleado` | create: ADMINISTRACION.EMPLEADO.CREATE, read: ADMINISTRACION.EMPLEADO.READ, update: ADMINISTRACION.EMPLEADO.UPDATE |
| POST | `/api/administracion/empleado` | `administracion.empleado` | `-` | create: ADMINISTRACION.EMPLEADO.CREATE, read: ADMINISTRACION.EMPLEADO.READ, update: ADMINISTRACION.EMPLEADO.UPDATE |
| PUT/PATCH | `/api/administracion/empleado/:id_empleado` | `administracion.empleado` | `id_empleado` | create: ADMINISTRACION.EMPLEADO.CREATE, read: ADMINISTRACION.EMPLEADO.READ, update: ADMINISTRACION.EMPLEADO.UPDATE |
| GET | `/api/administracion/empleado-posicion-pago` | `administracion.empleado_posicion_pago` | `-` | create: ADMINISTRACION.EMPLEADO_POSICION_PAGO.CREATE, read: ADMINISTRACION.EMPLEADO_POSICION_PAGO.READ, update: ADMINISTRACION.EMPLEADO_POSICION_PAGO.UPDATE |
| GET | `/api/administracion/empleado-posicion-pago/:id_empleado_posicion` | `administracion.empleado_posicion_pago` | `id_empleado_posicion` | create: ADMINISTRACION.EMPLEADO_POSICION_PAGO.CREATE, read: ADMINISTRACION.EMPLEADO_POSICION_PAGO.READ, update: ADMINISTRACION.EMPLEADO_POSICION_PAGO.UPDATE |
| POST | `/api/administracion/empleado-posicion-pago` | `administracion.empleado_posicion_pago` | `-` | create: ADMINISTRACION.EMPLEADO_POSICION_PAGO.CREATE, read: ADMINISTRACION.EMPLEADO_POSICION_PAGO.READ, update: ADMINISTRACION.EMPLEADO_POSICION_PAGO.UPDATE |
| PUT/PATCH | `/api/administracion/empleado-posicion-pago/:id_empleado_posicion` | `administracion.empleado_posicion_pago` | `id_empleado_posicion` | create: ADMINISTRACION.EMPLEADO_POSICION_PAGO.CREATE, read: ADMINISTRACION.EMPLEADO_POSICION_PAGO.READ, update: ADMINISTRACION.EMPLEADO_POSICION_PAGO.UPDATE |
| GET | `/api/administracion/empleado-registro-pago` | `administracion.empleado_registro_pago` | `-` | create: ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.CREATE, read: ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.READ, update: ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.UPDATE |
| GET | `/api/administracion/empleado-registro-pago/:id_pago` | `administracion.empleado_registro_pago` | `id_pago` | create: ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.CREATE, read: ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.READ, update: ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.UPDATE |
| POST | `/api/administracion/empleado-registro-pago/registrar` | pago + asiento contable | `-` | ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.CREATE |
| GET | `/api/registros/personas-parecidas` | tarea guiada (`registros.md`) | `-` | PERSONAS.ESTUDIANTE.REGISTRAR |
| POST | `/api/registros/estudiante` | tarea guiada (`registros.md`) | `-` | PERSONAS.ESTUDIANTE.REGISTRAR |
| POST | `/api/registros/responsable` | tarea guiada (`registros.md`) | `-` | PERSONAS.ESTUDIANTE_PADRE.CREATE |
| POST | `/api/registros/tutor` | tarea guiada (`registros.md`) | `-` | PERSONAS.TUTOR.REGISTRAR |
| POST | `/api/registros/personal` | tarea guiada (`registros.md`) | `-` | ADMINISTRACION.EMPLEADO.REGISTRAR |
| GET | `/api/registros/cursos` | tarea guiada (`registros.md`) | `-` | SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE |
| POST | `/api/registros/curso` | tarea guiada (`registros.md`) | `-` | SERVICIOS_EDUCATIVOS.CURSO_VERSION.CREATE |
| POST | `/api/registros/matricula` | tarea guiada (`registros.md`) | `-` | SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE |
| GET | `/api/registros/existencias` | tarea guiada (`registros.md`) | `-` | INVENTARIO.BIEN_LOTE.CREATE |
| POST | `/api/registros/compra` | tarea guiada (`registros.md`) | `-` | INVENTARIO.BIEN_LOTE.CREATE |
| POST | `/api/registros/ajuste-existencias` | tarea guiada (`registros.md`) | `-` | INVENTARIO.MOVIMIENTO_DETALLE.CREATE |
| POST | `/api/registros/proveedor` | tarea guiada (`registros.md`) | `-` | PERSONAS.PROVEEDOR.CREATE |
| GET | `/api/registros/deudas` | tarea guiada (`registros.md`) | `-` | DEUDA.DEUDA.READ |
| POST | `/api/registros/deuda` | tarea guiada (`registros.md`) | `-` | DEUDA.DEUDA.CREATE |
| POST | `/api/registros/deuda/:id/cuota` | tarea guiada (`registros.md`) | `-` | DEUDA.PAGO.CREATE |
| POST | `/api/registros/aula` | tarea guiada (`registros.md`) | `-` | INFRAESTRUCTURA.ESPACIO.CREATE |
| GET | `/api/registros/compra/opciones` | compras y deudas (`registros.md`) | `-` | INVENTARIO.BIEN_LOTE.CREATE |
| GET | `/api/registros/deuda/opciones` | compras y deudas (`registros.md`) | `-` | DEUDA.DEUDA.READ |
| GET | `/api/registros/por-pagar` | compras y deudas (`registros.md`) | `-` | DEUDA.DEUDA.READ |
| POST | `/api/registros/proveedor/:id/pago` | compras y deudas (`registros.md`) | `-` | DEUDA.PAGO.CREATE |
| GET | `/api/registros/documentos` | compras y deudas (`registros.md`) | `-` | CONTABILIDAD.LIBRO_MAYOR.READ |
| POST | `/api/registros/documentos/:tipo/:id/anular` | compras y deudas (`registros.md`) | `-` | CONTABILIDAD.TRANSACCION.REVERT |
| GET | `/api/registros/sin-asiento` | compras y deudas (`registros.md`) | `-` | CONTABILIDAD.LIBRO_MAYOR.READ |
| POST | `/api/registros/sin-asiento` | compras y deudas (`registros.md`) | `-` | CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS |
| GET | `/api/registros/inventario-y-mayor` | compras y deudas (`registros.md`) | `-` | CONTABILIDAD.LIBRO_MAYOR.READ |
| GET | `/api/catalogos/opciones` | opciones válidas por recurso y campo | `-` | sesión |
| GET | `/api/onboarding/tutoriales/progreso` | avance propio en los tutoriales | `-` | sesión |
| PUT | `/api/onboarding/tutoriales/progreso/:tutorialId` | guarda el avance propio en un tutorial | `-` | sesión |
| DELETE | `/api/onboarding/tutoriales/progreso/:tutorialId` | reinicia un tutorial propio (204) | `-` | sesión |
| DELETE | `/api/onboarding/tutoriales/progreso` | reinicia todo el avance propio (204) | `-` | sesión |
| GET | `/api/administracion/kpi` | `administracion.kpi` | `-` | create: ADMINISTRACION.KPI.CREATE, read: ADMINISTRACION.KPI.READ, update: ADMINISTRACION.KPI.UPDATE |
| GET | `/api/administracion/kpi/:id_kpi` | `administracion.kpi` | `id_kpi` | create: ADMINISTRACION.KPI.CREATE, read: ADMINISTRACION.KPI.READ, update: ADMINISTRACION.KPI.UPDATE |
| POST | `/api/administracion/kpi` | `administracion.kpi` | `-` | create: ADMINISTRACION.KPI.CREATE, read: ADMINISTRACION.KPI.READ, update: ADMINISTRACION.KPI.UPDATE |
| PUT/PATCH | `/api/administracion/kpi/:id_kpi` | `administracion.kpi` | `id_kpi` | create: ADMINISTRACION.KPI.CREATE, read: ADMINISTRACION.KPI.READ, update: ADMINISTRACION.KPI.UPDATE |
| GET | `/api/administracion/objetivo-kpi` | `administracion.objetivo_kpi` | `-` | create: ADMINISTRACION.OBJETIVO_KPI.CREATE, read: ADMINISTRACION.OBJETIVO_KPI.READ, update: ADMINISTRACION.OBJETIVO_KPI.UPDATE |
| GET | `/api/administracion/objetivo-kpi/:id_objetivo_kpi` | `administracion.objetivo_kpi` | `id_objetivo_kpi` | create: ADMINISTRACION.OBJETIVO_KPI.CREATE, read: ADMINISTRACION.OBJETIVO_KPI.READ, update: ADMINISTRACION.OBJETIVO_KPI.UPDATE |
| POST | `/api/administracion/objetivo-kpi` | `administracion.objetivo_kpi` | `-` | create: ADMINISTRACION.OBJETIVO_KPI.CREATE, read: ADMINISTRACION.OBJETIVO_KPI.READ, update: ADMINISTRACION.OBJETIVO_KPI.UPDATE |
| PUT/PATCH | `/api/administracion/objetivo-kpi/:id_objetivo_kpi` | `administracion.objetivo_kpi` | `id_objetivo_kpi` | create: ADMINISTRACION.OBJETIVO_KPI.CREATE, read: ADMINISTRACION.OBJETIVO_KPI.READ, update: ADMINISTRACION.OBJETIVO_KPI.UPDATE |
| GET | `/api/administracion/posicion` | `administracion.posicion` | `-` | create: ADMINISTRACION.POSICION.CREATE, read: ADMINISTRACION.POSICION.READ, update: ADMINISTRACION.POSICION.UPDATE |
| GET | `/api/administracion/posicion/:id_posicion` | `administracion.posicion` | `id_posicion` | create: ADMINISTRACION.POSICION.CREATE, read: ADMINISTRACION.POSICION.READ, update: ADMINISTRACION.POSICION.UPDATE |
| POST | `/api/administracion/posicion` | `administracion.posicion` | `-` | create: ADMINISTRACION.POSICION.CREATE, read: ADMINISTRACION.POSICION.READ, update: ADMINISTRACION.POSICION.UPDATE |
| PUT/PATCH | `/api/administracion/posicion/:id_posicion` | `administracion.posicion` | `id_posicion` | create: ADMINISTRACION.POSICION.CREATE, read: ADMINISTRACION.POSICION.READ, update: ADMINISTRACION.POSICION.UPDATE |
| GET | `/api/contabilidad/archivos-transaccion` | `contabilidad.archivos_transaccion` | `-` | create: CONTABILIDAD.ARCHIVOS_TRANSACCION.CREATE, read: CONTABILIDAD.ARCHIVOS_TRANSACCION.READ, update: CONTABILIDAD.ARCHIVOS_TRANSACCION.UPDATE |
| GET | `/api/contabilidad/archivos-transaccion/:id_archivo` | `contabilidad.archivos_transaccion` | `id_archivo` | create: CONTABILIDAD.ARCHIVOS_TRANSACCION.CREATE, read: CONTABILIDAD.ARCHIVOS_TRANSACCION.READ, update: CONTABILIDAD.ARCHIVOS_TRANSACCION.UPDATE |
| POST | `/api/contabilidad/archivos-transaccion` | `contabilidad.archivos_transaccion` | `-` | create: CONTABILIDAD.ARCHIVOS_TRANSACCION.CREATE, read: CONTABILIDAD.ARCHIVOS_TRANSACCION.READ, update: CONTABILIDAD.ARCHIVOS_TRANSACCION.UPDATE |
| PUT/PATCH | `/api/contabilidad/archivos-transaccion/:id_archivo` | `contabilidad.archivos_transaccion` | `id_archivo` | create: CONTABILIDAD.ARCHIVOS_TRANSACCION.CREATE, read: CONTABILIDAD.ARCHIVOS_TRANSACCION.READ, update: CONTABILIDAD.ARCHIVOS_TRANSACCION.UPDATE |
| GET | `/api/contabilidad/centro-costo` | `contabilidad.centro_costo` | `-` | create: CONTABILIDAD.CENTRO_COSTO.CREATE, read: CONTABILIDAD.CENTRO_COSTO.READ, update: CONTABILIDAD.CENTRO_COSTO.UPDATE |
| GET | `/api/contabilidad/centro-costo/:id_centro_costo` | `contabilidad.centro_costo` | `id_centro_costo` | create: CONTABILIDAD.CENTRO_COSTO.CREATE, read: CONTABILIDAD.CENTRO_COSTO.READ, update: CONTABILIDAD.CENTRO_COSTO.UPDATE |
| POST | `/api/contabilidad/centro-costo` | `contabilidad.centro_costo` | `-` | create: CONTABILIDAD.CENTRO_COSTO.CREATE, read: CONTABILIDAD.CENTRO_COSTO.READ, update: CONTABILIDAD.CENTRO_COSTO.UPDATE |
| PUT/PATCH | `/api/contabilidad/centro-costo/:id_centro_costo` | `contabilidad.centro_costo` | `id_centro_costo` | create: CONTABILIDAD.CENTRO_COSTO.CREATE, read: CONTABILIDAD.CENTRO_COSTO.READ, update: CONTABILIDAD.CENTRO_COSTO.UPDATE |
| GET | `/api/contabilidad/centro-costo-mapa` | `contabilidad.centro_costo_mapa` | `-` | create: CONTABILIDAD.CENTRO_COSTO_MAPA.CREATE, read: CONTABILIDAD.CENTRO_COSTO_MAPA.READ, update: CONTABILIDAD.CENTRO_COSTO_MAPA.UPDATE |
| GET | `/api/contabilidad/centro-costo-mapa/:id_cc_mapa` | `contabilidad.centro_costo_mapa` | `id_cc_mapa` | create: CONTABILIDAD.CENTRO_COSTO_MAPA.CREATE, read: CONTABILIDAD.CENTRO_COSTO_MAPA.READ, update: CONTABILIDAD.CENTRO_COSTO_MAPA.UPDATE |
| POST | `/api/contabilidad/centro-costo-mapa` | `contabilidad.centro_costo_mapa` | `-` | create: CONTABILIDAD.CENTRO_COSTO_MAPA.CREATE, read: CONTABILIDAD.CENTRO_COSTO_MAPA.READ, update: CONTABILIDAD.CENTRO_COSTO_MAPA.UPDATE |
| PUT/PATCH | `/api/contabilidad/centro-costo-mapa/:id_cc_mapa` | `contabilidad.centro_costo_mapa` | `id_cc_mapa` | create: CONTABILIDAD.CENTRO_COSTO_MAPA.CREATE, read: CONTABILIDAD.CENTRO_COSTO_MAPA.READ, update: CONTABILIDAD.CENTRO_COSTO_MAPA.UPDATE |
| GET | `/api/contabilidad/concepto-costo` | `contabilidad.concepto_costo` | `-` | create: CONTABILIDAD.CONCEPTO_COSTO.CREATE, read: CONTABILIDAD.CONCEPTO_COSTO.READ, update: CONTABILIDAD.CONCEPTO_COSTO.UPDATE |
| GET | `/api/contabilidad/concepto-costo/:id_concepto` | `contabilidad.concepto_costo` | `id_concepto` | create: CONTABILIDAD.CONCEPTO_COSTO.CREATE, read: CONTABILIDAD.CONCEPTO_COSTO.READ, update: CONTABILIDAD.CONCEPTO_COSTO.UPDATE |
| POST | `/api/contabilidad/concepto-costo` | `contabilidad.concepto_costo` | `-` | create: CONTABILIDAD.CONCEPTO_COSTO.CREATE, read: CONTABILIDAD.CONCEPTO_COSTO.READ, update: CONTABILIDAD.CONCEPTO_COSTO.UPDATE |
| PUT/PATCH | `/api/contabilidad/concepto-costo/:id_concepto` | `contabilidad.concepto_costo` | `id_concepto` | create: CONTABILIDAD.CONCEPTO_COSTO.CREATE, read: CONTABILIDAD.CONCEPTO_COSTO.READ, update: CONTABILIDAD.CONCEPTO_COSTO.UPDATE |
| GET | `/api/contabilidad/cuenta` | `contabilidad.cuenta` | `-` | create: CONTABILIDAD.CUENTA.CREATE, read: CONTABILIDAD.CUENTA.READ, update: CONTABILIDAD.CUENTA.UPDATE |
| GET | `/api/contabilidad/cuenta/:id_cuenta` | `contabilidad.cuenta` | `id_cuenta` | create: CONTABILIDAD.CUENTA.CREATE, read: CONTABILIDAD.CUENTA.READ, update: CONTABILIDAD.CUENTA.UPDATE |
| POST | `/api/contabilidad/cuenta` | `contabilidad.cuenta` | `-` | create: CONTABILIDAD.CUENTA.CREATE, read: CONTABILIDAD.CUENTA.READ, update: CONTABILIDAD.CUENTA.UPDATE |
| PUT/PATCH | `/api/contabilidad/cuenta/:id_cuenta` | `contabilidad.cuenta` | `id_cuenta` | create: CONTABILIDAD.CUENTA.CREATE, read: CONTABILIDAD.CUENTA.READ, update: CONTABILIDAD.CUENTA.UPDATE |
| GET | `/api/contabilidad/cuenta-asignacion` | `contabilidad.cuenta_asignacion` | `-` | create: CONTABILIDAD.CUENTA_ASIGNACION.CREATE, read: CONTABILIDAD.CUENTA_ASIGNACION.READ, update: CONTABILIDAD.CUENTA_ASIGNACION.UPDATE |
| GET | `/api/contabilidad/cuenta-asignacion/:id_cuenta_asignacion` | `contabilidad.cuenta_asignacion` | `id_cuenta_asignacion` | create: CONTABILIDAD.CUENTA_ASIGNACION.CREATE, read: CONTABILIDAD.CUENTA_ASIGNACION.READ, update: CONTABILIDAD.CUENTA_ASIGNACION.UPDATE |
| POST | `/api/contabilidad/cuenta-asignacion` | `contabilidad.cuenta_asignacion` | `-` | create: CONTABILIDAD.CUENTA_ASIGNACION.CREATE, read: CONTABILIDAD.CUENTA_ASIGNACION.READ, update: CONTABILIDAD.CUENTA_ASIGNACION.UPDATE |
| PUT/PATCH | `/api/contabilidad/cuenta-asignacion/:id_cuenta_asignacion` | `contabilidad.cuenta_asignacion` | `id_cuenta_asignacion` | create: CONTABILIDAD.CUENTA_ASIGNACION.CREATE, read: CONTABILIDAD.CUENTA_ASIGNACION.READ, update: CONTABILIDAD.CUENTA_ASIGNACION.UPDATE |
| GET | `/api/contabilidad/grupo-cuenta` | `contabilidad.grupo_cuenta` | `-` | create: CONTABILIDAD.GRUPO_CUENTA.CREATE, read: CONTABILIDAD.GRUPO_CUENTA.READ, update: CONTABILIDAD.GRUPO_CUENTA.UPDATE |
| GET | `/api/contabilidad/grupo-cuenta/:id_grupo_cuenta` | `contabilidad.grupo_cuenta` | `id_grupo_cuenta` | create: CONTABILIDAD.GRUPO_CUENTA.CREATE, read: CONTABILIDAD.GRUPO_CUENTA.READ, update: CONTABILIDAD.GRUPO_CUENTA.UPDATE |
| POST | `/api/contabilidad/grupo-cuenta` | `contabilidad.grupo_cuenta` | `-` | create: CONTABILIDAD.GRUPO_CUENTA.CREATE, read: CONTABILIDAD.GRUPO_CUENTA.READ, update: CONTABILIDAD.GRUPO_CUENTA.UPDATE |
| PUT/PATCH | `/api/contabilidad/grupo-cuenta/:id_grupo_cuenta` | `contabilidad.grupo_cuenta` | `id_grupo_cuenta` | create: CONTABILIDAD.GRUPO_CUENTA.CREATE, read: CONTABILIDAD.GRUPO_CUENTA.READ, update: CONTABILIDAD.GRUPO_CUENTA.UPDATE |
| GET | `/api/contabilidad/pago-tutor` | `contabilidad.pago_tutor` | `-` | create: CONTABILIDAD.PAGO_TUTOR.CREATE, read: CONTABILIDAD.PAGO_TUTOR.READ, update: CONTABILIDAD.PAGO_TUTOR.UPDATE |
| GET | `/api/contabilidad/pago-tutor/:id_pago_tutor` | `contabilidad.pago_tutor` | `id_pago_tutor` | create: CONTABILIDAD.PAGO_TUTOR.CREATE, read: CONTABILIDAD.PAGO_TUTOR.READ, update: CONTABILIDAD.PAGO_TUTOR.UPDATE |
| POST | `/api/contabilidad/pago-tutor` | `contabilidad.pago_tutor` | `-` | create: CONTABILIDAD.PAGO_TUTOR.CREATE, read: CONTABILIDAD.PAGO_TUTOR.READ, update: CONTABILIDAD.PAGO_TUTOR.UPDATE |
| PUT/PATCH | `/api/contabilidad/pago-tutor/:id_pago_tutor` | `contabilidad.pago_tutor` | `id_pago_tutor` | create: CONTABILIDAD.PAGO_TUTOR.CREATE, read: CONTABILIDAD.PAGO_TUTOR.READ, update: CONTABILIDAD.PAGO_TUTOR.UPDATE |
| GET | `/api/contabilidad/pago-tutor-detalle` | `contabilidad.pago_tutor_detalle` | `-` | create: CONTABILIDAD.PAGO_TUTOR_DETALLE.CREATE, read: CONTABILIDAD.PAGO_TUTOR_DETALLE.READ, update: CONTABILIDAD.PAGO_TUTOR_DETALLE.UPDATE |
| GET | `/api/contabilidad/pago-tutor-detalle/:id_pago_tutor_detalle` | `contabilidad.pago_tutor_detalle` | `id_pago_tutor_detalle` | create: CONTABILIDAD.PAGO_TUTOR_DETALLE.CREATE, read: CONTABILIDAD.PAGO_TUTOR_DETALLE.READ, update: CONTABILIDAD.PAGO_TUTOR_DETALLE.UPDATE |
| POST | `/api/contabilidad/pago-tutor-detalle` | `contabilidad.pago_tutor_detalle` | `-` | create: CONTABILIDAD.PAGO_TUTOR_DETALLE.CREATE, read: CONTABILIDAD.PAGO_TUTOR_DETALLE.READ, update: CONTABILIDAD.PAGO_TUTOR_DETALLE.UPDATE |
| PUT/PATCH | `/api/contabilidad/pago-tutor-detalle/:id_pago_tutor_detalle` | `contabilidad.pago_tutor_detalle` | `id_pago_tutor_detalle` | create: CONTABILIDAD.PAGO_TUTOR_DETALLE.CREATE, read: CONTABILIDAD.PAGO_TUTOR_DETALLE.READ, update: CONTABILIDAD.PAGO_TUTOR_DETALLE.UPDATE |
| GET | `/api/contabilidad/transaccion` | `contabilidad.transaccion` | `-` | create: CONTABILIDAD.TRANSACCION.CREATE, read: CONTABILIDAD.TRANSACCION.READ, update: CONTABILIDAD.TRANSACCION.UPDATE |
| GET | `/api/contabilidad/transaccion/:id_transaccion` | `contabilidad.transaccion` | `id_transaccion` | create: CONTABILIDAD.TRANSACCION.CREATE, read: CONTABILIDAD.TRANSACCION.READ, update: CONTABILIDAD.TRANSACCION.UPDATE |
| POST | `/api/contabilidad/transaccion` | `contabilidad.transaccion` | `-` | create: CONTABILIDAD.TRANSACCION.CREATE, read: CONTABILIDAD.TRANSACCION.READ, update: CONTABILIDAD.TRANSACCION.UPDATE |
| PUT/PATCH | `/api/contabilidad/transaccion/:id_transaccion` | `contabilidad.transaccion` | `id_transaccion` | create: CONTABILIDAD.TRANSACCION.CREATE, read: CONTABILIDAD.TRANSACCION.READ, update: CONTABILIDAD.TRANSACCION.UPDATE |
| GET | `/api/contabilidad/transaccion-movimiento-cuenta` | `contabilidad.transaccion_movimiento_cuenta` | `-` | create: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.CREATE, read: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.READ, update: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.UPDATE |
| GET | `/api/contabilidad/transaccion-movimiento-cuenta/:id_movimiento` | `contabilidad.transaccion_movimiento_cuenta` | `id_movimiento` | create: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.CREATE, read: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.READ, update: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.UPDATE |
| POST | `/api/contabilidad/transaccion-movimiento-cuenta` | `contabilidad.transaccion_movimiento_cuenta` | `-` | create: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.CREATE, read: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.READ, update: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.UPDATE |
| PUT/PATCH | `/api/contabilidad/transaccion-movimiento-cuenta/:id_movimiento` | `contabilidad.transaccion_movimiento_cuenta` | `id_movimiento` | create: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.CREATE, read: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.READ, update: CONTABILIDAD.TRANSACCION_MOVIMIENTO_CUENTA.UPDATE |
| GET | `/api/deuda/deuda` | `deuda.deuda` | `-` | create: DEUDA.DEUDA.CREATE, read: DEUDA.DEUDA.READ, update: DEUDA.DEUDA.UPDATE |
| GET | `/api/deuda/deuda/:id_deuda` | `deuda.deuda` | `id_deuda` | create: DEUDA.DEUDA.CREATE, read: DEUDA.DEUDA.READ, update: DEUDA.DEUDA.UPDATE |
| POST | `/api/deuda/deuda` | `deuda.deuda` | `-` | create: DEUDA.DEUDA.CREATE, read: DEUDA.DEUDA.READ, update: DEUDA.DEUDA.UPDATE |
| PUT/PATCH | `/api/deuda/deuda/:id_deuda` | `deuda.deuda` | `id_deuda` | create: DEUDA.DEUDA.CREATE, read: DEUDA.DEUDA.READ, update: DEUDA.DEUDA.UPDATE |
| GET | `/api/deuda/pago` | `deuda.pago` | `-` | create: DEUDA.PAGO.CREATE, read: DEUDA.PAGO.READ, update: DEUDA.PAGO.UPDATE |
| GET | `/api/deuda/pago/:id_pago` | `deuda.pago` | `id_pago` | create: DEUDA.PAGO.CREATE, read: DEUDA.PAGO.READ, update: DEUDA.PAGO.UPDATE |
| POST | `/api/deuda/pago` | `deuda.pago` | `-` | create: DEUDA.PAGO.CREATE, read: DEUDA.PAGO.READ, update: DEUDA.PAGO.UPDATE |
| PUT/PATCH | `/api/deuda/pago/:id_pago` | `deuda.pago` | `id_pago` | create: DEUDA.PAGO.CREATE, read: DEUDA.PAGO.READ, update: DEUDA.PAGO.UPDATE |
| GET | `/api/infraestructura/edificio` | `infraestructura.edificio` | `-` | create: INFRAESTRUCTURA.EDIFICIO.CREATE, read: INFRAESTRUCTURA.EDIFICIO.READ, update: INFRAESTRUCTURA.EDIFICIO.UPDATE |
| GET | `/api/infraestructura/edificio/:id_edificio` | `infraestructura.edificio` | `id_edificio` | create: INFRAESTRUCTURA.EDIFICIO.CREATE, read: INFRAESTRUCTURA.EDIFICIO.READ, update: INFRAESTRUCTURA.EDIFICIO.UPDATE |
| POST | `/api/infraestructura/edificio` | `infraestructura.edificio` | `-` | create: INFRAESTRUCTURA.EDIFICIO.CREATE, read: INFRAESTRUCTURA.EDIFICIO.READ, update: INFRAESTRUCTURA.EDIFICIO.UPDATE |
| PUT/PATCH | `/api/infraestructura/edificio/:id_edificio` | `infraestructura.edificio` | `id_edificio` | create: INFRAESTRUCTURA.EDIFICIO.CREATE, read: INFRAESTRUCTURA.EDIFICIO.READ, update: INFRAESTRUCTURA.EDIFICIO.UPDATE |
| GET | `/api/infraestructura/encargado` | `infraestructura.encargado` | `-` | create: INFRAESTRUCTURA.ENCARGADO.CREATE, read: INFRAESTRUCTURA.ENCARGADO.READ, update: INFRAESTRUCTURA.ENCARGADO.UPDATE |
| GET | `/api/infraestructura/encargado/:id_asignacion` | `infraestructura.encargado` | `id_asignacion` | create: INFRAESTRUCTURA.ENCARGADO.CREATE, read: INFRAESTRUCTURA.ENCARGADO.READ, update: INFRAESTRUCTURA.ENCARGADO.UPDATE |
| POST | `/api/infraestructura/encargado` | `infraestructura.encargado` | `-` | create: INFRAESTRUCTURA.ENCARGADO.CREATE, read: INFRAESTRUCTURA.ENCARGADO.READ, update: INFRAESTRUCTURA.ENCARGADO.UPDATE |
| PUT/PATCH | `/api/infraestructura/encargado/:id_asignacion` | `infraestructura.encargado` | `id_asignacion` | create: INFRAESTRUCTURA.ENCARGADO.CREATE, read: INFRAESTRUCTURA.ENCARGADO.READ, update: INFRAESTRUCTURA.ENCARGADO.UPDATE |
| GET | `/api/infraestructura/espacio` | `infraestructura.espacio` | `-` | create: INFRAESTRUCTURA.ESPACIO.CREATE, read: INFRAESTRUCTURA.ESPACIO.READ, update: INFRAESTRUCTURA.ESPACIO.UPDATE |
| GET | `/api/infraestructura/espacio/:id_espacio` | `infraestructura.espacio` | `id_espacio` | create: INFRAESTRUCTURA.ESPACIO.CREATE, read: INFRAESTRUCTURA.ESPACIO.READ, update: INFRAESTRUCTURA.ESPACIO.UPDATE |
| POST | `/api/infraestructura/espacio` | `infraestructura.espacio` | `-` | create: INFRAESTRUCTURA.ESPACIO.CREATE, read: INFRAESTRUCTURA.ESPACIO.READ, update: INFRAESTRUCTURA.ESPACIO.UPDATE |
| PUT/PATCH | `/api/infraestructura/espacio/:id_espacio` | `infraestructura.espacio` | `id_espacio` | create: INFRAESTRUCTURA.ESPACIO.CREATE, read: INFRAESTRUCTURA.ESPACIO.READ, update: INFRAESTRUCTURA.ESPACIO.UPDATE |
| GET | `/api/infraestructura/sucursal` | `infraestructura.sucursal` | `-` | create: INFRAESTRUCTURA.SUCURSAL.CREATE, read: INFRAESTRUCTURA.SUCURSAL.READ, update: INFRAESTRUCTURA.SUCURSAL.UPDATE |
| GET | `/api/infraestructura/sucursal/:id_sucursal` | `infraestructura.sucursal` | `id_sucursal` | create: INFRAESTRUCTURA.SUCURSAL.CREATE, read: INFRAESTRUCTURA.SUCURSAL.READ, update: INFRAESTRUCTURA.SUCURSAL.UPDATE |
| POST | `/api/infraestructura/sucursal` | `infraestructura.sucursal` | `-` | create: INFRAESTRUCTURA.SUCURSAL.CREATE, read: INFRAESTRUCTURA.SUCURSAL.READ, update: INFRAESTRUCTURA.SUCURSAL.UPDATE |
| PUT/PATCH | `/api/infraestructura/sucursal/:id_sucursal` | `infraestructura.sucursal` | `id_sucursal` | create: INFRAESTRUCTURA.SUCURSAL.CREATE, read: INFRAESTRUCTURA.SUCURSAL.READ, update: INFRAESTRUCTURA.SUCURSAL.UPDATE |
| GET | `/api/infraestructura/tienda` | `infraestructura.tienda` | `-` | create: INFRAESTRUCTURA.TIENDA.CREATE, read: INFRAESTRUCTURA.TIENDA.READ, update: INFRAESTRUCTURA.TIENDA.UPDATE |
| GET | `/api/infraestructura/tienda/:id_tienda` | `infraestructura.tienda` | `id_tienda` | create: INFRAESTRUCTURA.TIENDA.CREATE, read: INFRAESTRUCTURA.TIENDA.READ, update: INFRAESTRUCTURA.TIENDA.UPDATE |
| POST | `/api/infraestructura/tienda` | `infraestructura.tienda` | `-` | create: INFRAESTRUCTURA.TIENDA.CREATE, read: INFRAESTRUCTURA.TIENDA.READ, update: INFRAESTRUCTURA.TIENDA.UPDATE |
| PUT/PATCH | `/api/infraestructura/tienda/:id_tienda` | `infraestructura.tienda` | `id_tienda` | create: INFRAESTRUCTURA.TIENDA.CREATE, read: INFRAESTRUCTURA.TIENDA.READ, update: INFRAESTRUCTURA.TIENDA.UPDATE |
| GET | `/api/inventario/bien` | `inventario.bien` | `-` | create: INVENTARIO.BIEN.CREATE, read: INVENTARIO.BIEN.READ, update: INVENTARIO.BIEN.UPDATE |
| GET | `/api/inventario/bien/:id_bien` | `inventario.bien` | `id_bien` | create: INVENTARIO.BIEN.CREATE, read: INVENTARIO.BIEN.READ, update: INVENTARIO.BIEN.UPDATE |
| POST | `/api/inventario/bien` | `inventario.bien` | `-` | create: INVENTARIO.BIEN.CREATE, read: INVENTARIO.BIEN.READ, update: INVENTARIO.BIEN.UPDATE |
| PUT/PATCH | `/api/inventario/bien/:id_bien` | `inventario.bien` | `id_bien` | create: INVENTARIO.BIEN.CREATE, read: INVENTARIO.BIEN.READ, update: INVENTARIO.BIEN.UPDATE |
| GET | `/api/inventario/bien-instancia` | `inventario.bien_instancia` | `-` | create: INVENTARIO.BIEN_INSTANCIA.CREATE, read: INVENTARIO.BIEN_INSTANCIA.READ, update: INVENTARIO.BIEN_INSTANCIA.UPDATE |
| GET | `/api/inventario/bien-instancia/:id_bien_instancia` | `inventario.bien_instancia` | `id_bien_instancia` | create: INVENTARIO.BIEN_INSTANCIA.CREATE, read: INVENTARIO.BIEN_INSTANCIA.READ, update: INVENTARIO.BIEN_INSTANCIA.UPDATE |
| POST | `/api/inventario/bien-instancia` | `inventario.bien_instancia` | `-` | create: INVENTARIO.BIEN_INSTANCIA.CREATE, read: INVENTARIO.BIEN_INSTANCIA.READ, update: INVENTARIO.BIEN_INSTANCIA.UPDATE |
| PUT/PATCH | `/api/inventario/bien-instancia/:id_bien_instancia` | `inventario.bien_instancia` | `id_bien_instancia` | create: INVENTARIO.BIEN_INSTANCIA.CREATE, read: INVENTARIO.BIEN_INSTANCIA.READ, update: INVENTARIO.BIEN_INSTANCIA.UPDATE |
| GET | `/api/inventario/bien-lote` | `inventario.bien_lote` | `-` | create: INVENTARIO.BIEN_LOTE.CREATE, read: INVENTARIO.BIEN_LOTE.READ, update: INVENTARIO.BIEN_LOTE.UPDATE |
| GET | `/api/inventario/bien-lote/:id_lote` | `inventario.bien_lote` | `id_lote` | create: INVENTARIO.BIEN_LOTE.CREATE, read: INVENTARIO.BIEN_LOTE.READ, update: INVENTARIO.BIEN_LOTE.UPDATE |
| POST | `/api/inventario/bien-lote` | `inventario.bien_lote` | `-` | create: INVENTARIO.BIEN_LOTE.CREATE, read: INVENTARIO.BIEN_LOTE.READ, update: INVENTARIO.BIEN_LOTE.UPDATE |
| PUT/PATCH | `/api/inventario/bien-lote/:id_lote` | `inventario.bien_lote` | `id_lote` | create: INVENTARIO.BIEN_LOTE.CREATE, read: INVENTARIO.BIEN_LOTE.READ, update: INVENTARIO.BIEN_LOTE.UPDATE |
| GET | `/api/inventario/movimiento-detalle` | `inventario.movimiento_detalle` | `-` | create: INVENTARIO.MOVIMIENTO_DETALLE.CREATE, read: INVENTARIO.MOVIMIENTO_DETALLE.READ, update: INVENTARIO.MOVIMIENTO_DETALLE.UPDATE |
| GET | `/api/inventario/movimiento-detalle/:id_movimiento` | `inventario.movimiento_detalle` | `id_movimiento` | create: INVENTARIO.MOVIMIENTO_DETALLE.CREATE, read: INVENTARIO.MOVIMIENTO_DETALLE.READ, update: INVENTARIO.MOVIMIENTO_DETALLE.UPDATE |
| POST | `/api/inventario/movimiento-detalle` | `inventario.movimiento_detalle` | `-` | create: INVENTARIO.MOVIMIENTO_DETALLE.CREATE, read: INVENTARIO.MOVIMIENTO_DETALLE.READ, update: INVENTARIO.MOVIMIENTO_DETALLE.UPDATE |
| PUT/PATCH | `/api/inventario/movimiento-detalle/:id_movimiento` | `inventario.movimiento_detalle` | `id_movimiento` | create: INVENTARIO.MOVIMIENTO_DETALLE.CREATE, read: INVENTARIO.MOVIMIENTO_DETALLE.READ, update: INVENTARIO.MOVIMIENTO_DETALLE.UPDATE |
| GET | `/api/personas/estudiante` | `persona.persona_estudiante` | `-` | create: PERSONAS.PERSONA_ESTUDIANTE.CREATE, read: PERSONAS.PERSONA_ESTUDIANTE.READ, update: PERSONAS.PERSONA_ESTUDIANTE.UPDATE |
| GET | `/api/personas/estudiante/:id_persona` | `persona.persona_estudiante` | `id_persona` | create: PERSONAS.PERSONA_ESTUDIANTE.CREATE, read: PERSONAS.PERSONA_ESTUDIANTE.READ, update: PERSONAS.PERSONA_ESTUDIANTE.UPDATE |
| POST | `/api/personas/estudiante` | `persona.persona_estudiante` | `-` | create: PERSONAS.PERSONA_ESTUDIANTE.CREATE, read: PERSONAS.PERSONA_ESTUDIANTE.READ, update: PERSONAS.PERSONA_ESTUDIANTE.UPDATE |
| PUT/PATCH | `/api/personas/estudiante/:id_persona` | `persona.persona_estudiante` | `id_persona` | create: PERSONAS.PERSONA_ESTUDIANTE.CREATE, read: PERSONAS.PERSONA_ESTUDIANTE.READ, update: PERSONAS.PERSONA_ESTUDIANTE.UPDATE |
| GET | `/api/personas/estudiante-padre` | `persona.estudiante_padre` | `-` | create: PERSONAS.ESTUDIANTE_PADRE.CREATE, read: PERSONAS.ESTUDIANTE_PADRE.READ, update: PERSONAS.ESTUDIANTE_PADRE.UPDATE |
| GET | `/api/personas/estudiante-padre/:id_asociacion` | `persona.estudiante_padre` | `id_asociacion` | create: PERSONAS.ESTUDIANTE_PADRE.CREATE, read: PERSONAS.ESTUDIANTE_PADRE.READ, update: PERSONAS.ESTUDIANTE_PADRE.UPDATE |
| POST | `/api/personas/estudiante-padre` | `persona.estudiante_padre` | `-` | create: PERSONAS.ESTUDIANTE_PADRE.CREATE, read: PERSONAS.ESTUDIANTE_PADRE.READ, update: PERSONAS.ESTUDIANTE_PADRE.UPDATE |
| PUT/PATCH | `/api/personas/estudiante-padre/:id_asociacion` | `persona.estudiante_padre` | `id_asociacion` | create: PERSONAS.ESTUDIANTE_PADRE.CREATE, read: PERSONAS.ESTUDIANTE_PADRE.READ, update: PERSONAS.ESTUDIANTE_PADRE.UPDATE |
| GET | `/api/personas/padre` | `persona.persona_padre` | `-` | create: PERSONAS.PERSONA_PADRE.CREATE, read: PERSONAS.PERSONA_PADRE.READ, update: PERSONAS.PERSONA_PADRE.UPDATE |
| GET | `/api/personas/padre/:id_padre` | `persona.persona_padre` | `id_padre` | create: PERSONAS.PERSONA_PADRE.CREATE, read: PERSONAS.PERSONA_PADRE.READ, update: PERSONAS.PERSONA_PADRE.UPDATE |
| POST | `/api/personas/padre` | `persona.persona_padre` | `-` | create: PERSONAS.PERSONA_PADRE.CREATE, read: PERSONAS.PERSONA_PADRE.READ, update: PERSONAS.PERSONA_PADRE.UPDATE |
| PUT/PATCH | `/api/personas/padre/:id_padre` | `persona.persona_padre` | `id_padre` | create: PERSONAS.PERSONA_PADRE.CREATE, read: PERSONAS.PERSONA_PADRE.READ, update: PERSONAS.PERSONA_PADRE.UPDATE |
| GET | `/api/personas/proveedor` | `persona.proveedor` | `-` | create: PERSONAS.PROVEEDOR.CREATE, read: PERSONAS.PROVEEDOR.READ, update: PERSONAS.PROVEEDOR.UPDATE |
| GET | `/api/personas/proveedor/:id_proveedor` | `persona.proveedor` | `id_proveedor` | create: PERSONAS.PROVEEDOR.CREATE, read: PERSONAS.PROVEEDOR.READ, update: PERSONAS.PROVEEDOR.UPDATE |
| POST | `/api/personas/proveedor` | `persona.proveedor` | `-` | create: PERSONAS.PROVEEDOR.CREATE, read: PERSONAS.PROVEEDOR.READ, update: PERSONAS.PROVEEDOR.UPDATE |
| PUT/PATCH | `/api/personas/proveedor/:id_proveedor` | `persona.proveedor` | `id_proveedor` | create: PERSONAS.PROVEEDOR.CREATE, read: PERSONAS.PROVEEDOR.READ, update: PERSONAS.PROVEEDOR.UPDATE |
| GET | `/api/personas/tutor` | `persona.persona_tutor` | `-` | create: PERSONAS.PERSONA_TUTOR.CREATE, read: PERSONAS.PERSONA_TUTOR.READ, update: PERSONAS.PERSONA_TUTOR.UPDATE |
| GET | `/api/personas/tutor/:id_tutor` | `persona.persona_tutor` | `id_tutor` | create: PERSONAS.PERSONA_TUTOR.CREATE, read: PERSONAS.PERSONA_TUTOR.READ, update: PERSONAS.PERSONA_TUTOR.UPDATE |
| POST | `/api/personas/tutor` | `persona.persona_tutor` | `-` | create: PERSONAS.PERSONA_TUTOR.CREATE, read: PERSONAS.PERSONA_TUTOR.READ, update: PERSONAS.PERSONA_TUTOR.UPDATE |
| PUT/PATCH | `/api/personas/tutor/:id_tutor` | `persona.persona_tutor` | `id_tutor` | create: PERSONAS.PERSONA_TUTOR.CREATE, read: PERSONAS.PERSONA_TUTOR.READ, update: PERSONAS.PERSONA_TUTOR.UPDATE |
| GET | `/api/personas/unidad-educativa` | `persona.unidad_educativa` | `-` | create: PERSONAS.UNIDAD_EDUCATIVA.CREATE, read: PERSONAS.UNIDAD_EDUCATIVA.READ, update: PERSONAS.UNIDAD_EDUCATIVA.UPDATE |
| GET | `/api/personas/unidad-educativa/:id_unidad_educativa` | `persona.unidad_educativa` | `id_unidad_educativa` | create: PERSONAS.UNIDAD_EDUCATIVA.CREATE, read: PERSONAS.UNIDAD_EDUCATIVA.READ, update: PERSONAS.UNIDAD_EDUCATIVA.UPDATE |
| POST | `/api/personas/unidad-educativa` | `persona.unidad_educativa` | `-` | create: PERSONAS.UNIDAD_EDUCATIVA.CREATE, read: PERSONAS.UNIDAD_EDUCATIVA.READ, update: PERSONAS.UNIDAD_EDUCATIVA.UPDATE |
| PUT/PATCH | `/api/personas/unidad-educativa/:id_unidad_educativa` | `persona.unidad_educativa` | `id_unidad_educativa` | create: PERSONAS.UNIDAD_EDUCATIVA.CREATE, read: PERSONAS.UNIDAD_EDUCATIVA.READ, update: PERSONAS.UNIDAD_EDUCATIVA.UPDATE |
| GET | `/api/personas/usuario` | `persona.persona_usuario` | `-` | create: PERSONAS.PERSONA_USUARIO.CREATE, read: PERSONAS.PERSONA_USUARIO.READ, update: PERSONAS.PERSONA_USUARIO.UPDATE |
| GET | `/api/personas/usuario/:id_persona` | `persona.persona_usuario` | `id_persona` | create: PERSONAS.PERSONA_USUARIO.CREATE, read: PERSONAS.PERSONA_USUARIO.READ, update: PERSONAS.PERSONA_USUARIO.UPDATE |
| POST | `/api/personas/usuario` | `persona.persona_usuario` | `-` | create: PERSONAS.PERSONA_USUARIO.CREATE, read: PERSONAS.PERSONA_USUARIO.READ, update: PERSONAS.PERSONA_USUARIO.UPDATE |
| PUT/PATCH | `/api/personas/usuario/:id_persona` | `persona.persona_usuario` | `id_persona` | create: PERSONAS.PERSONA_USUARIO.CREATE, read: PERSONAS.PERSONA_USUARIO.READ, update: PERSONAS.PERSONA_USUARIO.UPDATE |
| GET | `/api/seguridad/permiso` | `seguridad.permiso` | `-` | Sin permiso explícito heredado |
| GET | `/api/seguridad/permiso/:id_permiso` | `seguridad.permiso` | `id_permiso` | Sin permiso explícito heredado |
| POST | `/api/seguridad/permiso` | `seguridad.permiso` | `-` | Sin permiso explícito heredado |
| PUT/PATCH | `/api/seguridad/permiso/:id_permiso` | `seguridad.permiso` | `id_permiso` | Sin permiso explícito heredado |
| GET | `/api/seguridad/rol` | `seguridad.rol` | `-` | Sin permiso explícito heredado |
| GET | `/api/seguridad/rol/:id_rol` | `seguridad.rol` | `id_rol` | Sin permiso explícito heredado |
| POST | `/api/seguridad/rol` | `seguridad.rol` | `-` | Sin permiso explícito heredado |
| PUT/PATCH | `/api/seguridad/rol/:id_rol` | `seguridad.rol` | `id_rol` | Sin permiso explícito heredado |
| GET | `/api/seguridad/rol-permiso` | `seguridad.rol_permiso` | `-` | Sin permiso explícito heredado |
| GET | `/api/seguridad/rol-permiso/:id_rol/:id_permiso` | `seguridad.rol_permiso` | `id_rol, id_permiso` | Sin permiso explícito heredado |
| POST | `/api/seguridad/rol-permiso` | `seguridad.rol_permiso` | `-` | Sin permiso explícito heredado |
| PUT/PATCH | `/api/seguridad/rol-permiso/:id_rol/:id_permiso` | `seguridad.rol_permiso` | `id_rol, id_permiso` | Sin permiso explícito heredado |
| GET | `/api/seguridad/usuario-permiso` | `seguridad.usuario_permiso` | `-` | Sin permiso explícito heredado |
| GET | `/api/seguridad/usuario-permiso/:id_persona/:id_permiso` | `seguridad.usuario_permiso` | `id_persona, id_permiso` | Sin permiso explícito heredado |
| POST | `/api/seguridad/usuario-permiso` | `seguridad.usuario_permiso` | `-` | Sin permiso explícito heredado |
| PUT/PATCH | `/api/seguridad/usuario-permiso/:id_persona/:id_permiso` | `seguridad.usuario_permiso` | `id_persona, id_permiso` | Sin permiso explícito heredado |
| GET | `/api/seguridad/usuario-rol` | `seguridad.usuario_rol` | `-` | Sin permiso explícito heredado |
| GET | `/api/seguridad/usuario-rol/:id_persona/:id_rol` | `seguridad.usuario_rol` | `id_persona, id_rol` | Sin permiso explícito heredado |
| POST | `/api/seguridad/usuario-rol` | `seguridad.usuario_rol` | `-` | Sin permiso explícito heredado |
| PUT/PATCH | `/api/seguridad/usuario-rol/:id_persona/:id_rol` | `seguridad.usuario_rol` | `id_persona, id_rol` | Sin permiso explícito heredado |
| GET | `/api/servicios_educativos/asistencia-clase-curso` | `servicios_educativos.asistencia_clase_curso` | `-` | create: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.UPDATE |
| GET | `/api/servicios_educativos/asistencia-clase-curso/:id_asistencia` | `servicios_educativos.asistencia_clase_curso` | `id_asistencia` | create: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.UPDATE |
| POST | `/api/servicios_educativos/asistencia-clase-curso` | `servicios_educativos.asistencia_clase_curso` | `-` | create: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/asistencia-clase-curso/:id_asistencia` | `servicios_educativos.asistencia_clase_curso` | `id_asistencia` | create: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.UPDATE |
| GET | `/api/servicios_educativos/clase-curso` | `servicios_educativos.clase_curso` | `-` | create: SERVICIOS_EDUCATIVOS.CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.CLASE_CURSO.UPDATE |
| GET | `/api/servicios_educativos/clase-curso/:id_clase_curso` | `servicios_educativos.clase_curso` | `id_clase_curso` | create: SERVICIOS_EDUCATIVOS.CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.CLASE_CURSO.UPDATE |
| POST | `/api/servicios_educativos/clase-curso` | `servicios_educativos.clase_curso` | `-` | create: SERVICIOS_EDUCATIVOS.CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.CLASE_CURSO.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/clase-curso/:id_clase_curso` | `servicios_educativos.clase_curso` | `id_clase_curso` | create: SERVICIOS_EDUCATIVOS.CLASE_CURSO.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_CURSO.READ, update: SERVICIOS_EDUCATIVOS.CLASE_CURSO.UPDATE |
| GET | `/api/servicios_educativos/clase-por-hora` | `servicios_educativos.clase_por_hora` | `-` | create: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.READ, update: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.UPDATE |
| GET | `/api/servicios_educativos/clase-por-hora/:id_clase` | `servicios_educativos.clase_por_hora` | `id_clase` | create: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.READ, update: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.UPDATE |
| POST | `/api/servicios_educativos/clase-por-hora` | `servicios_educativos.clase_por_hora` | `-` | create: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.READ, update: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/clase-por-hora/:id_clase` | `servicios_educativos.clase_por_hora` | `id_clase` | create: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.CREATE, read: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.READ, update: SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.UPDATE |
| GET | `/api/servicios_educativos/curso-version` | `servicios_educativos.curso_version` | `-` | create: SERVICIOS_EDUCATIVOS.CURSO_VERSION.CREATE, read: SERVICIOS_EDUCATIVOS.CURSO_VERSION.READ, update: SERVICIOS_EDUCATIVOS.CURSO_VERSION.UPDATE |
| GET | `/api/servicios_educativos/curso-version/:id_curso_version` | `servicios_educativos.curso_version` | `id_curso_version` | create: SERVICIOS_EDUCATIVOS.CURSO_VERSION.CREATE, read: SERVICIOS_EDUCATIVOS.CURSO_VERSION.READ, update: SERVICIOS_EDUCATIVOS.CURSO_VERSION.UPDATE |
| POST | `/api/servicios_educativos/curso-version` | `servicios_educativos.curso_version` | `-` | create: SERVICIOS_EDUCATIVOS.CURSO_VERSION.CREATE, read: SERVICIOS_EDUCATIVOS.CURSO_VERSION.READ, update: SERVICIOS_EDUCATIVOS.CURSO_VERSION.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/curso-version/:id_curso_version` | `servicios_educativos.curso_version` | `id_curso_version` | create: SERVICIOS_EDUCATIVOS.CURSO_VERSION.CREATE, read: SERVICIOS_EDUCATIVOS.CURSO_VERSION.READ, update: SERVICIOS_EDUCATIVOS.CURSO_VERSION.UPDATE |
| GET | `/api/servicios_educativos/horarios` | `servicios_educativos.horarios` | `-` | create: SERVICIOS_EDUCATIVOS.HORARIOS.CREATE, read: SERVICIOS_EDUCATIVOS.HORARIOS.READ, update: SERVICIOS_EDUCATIVOS.HORARIOS.UPDATE |
| GET | `/api/servicios_educativos/horarios/:id_horario` | `servicios_educativos.horarios` | `id_horario` | create: SERVICIOS_EDUCATIVOS.HORARIOS.CREATE, read: SERVICIOS_EDUCATIVOS.HORARIOS.READ, update: SERVICIOS_EDUCATIVOS.HORARIOS.UPDATE |
| POST | `/api/servicios_educativos/horarios` | `servicios_educativos.horarios` | `-` | create: SERVICIOS_EDUCATIVOS.HORARIOS.CREATE, read: SERVICIOS_EDUCATIVOS.HORARIOS.READ, update: SERVICIOS_EDUCATIVOS.HORARIOS.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/horarios/:id_horario` | `servicios_educativos.horarios` | `id_horario` | create: SERVICIOS_EDUCATIVOS.HORARIOS.CREATE, read: SERVICIOS_EDUCATIVOS.HORARIOS.READ, update: SERVICIOS_EDUCATIVOS.HORARIOS.UPDATE |
| GET | `/api/servicios_educativos/materia-tree` | `servicios_educativos.materia_tree` | `-` | create: SERVICIOS_EDUCATIVOS.MATERIA_TREE.CREATE, read: SERVICIOS_EDUCATIVOS.MATERIA_TREE.READ, update: SERVICIOS_EDUCATIVOS.MATERIA_TREE.UPDATE |
| GET | `/api/servicios_educativos/materia-tree/:id_tree` | `servicios_educativos.materia_tree` | `id_tree` | create: SERVICIOS_EDUCATIVOS.MATERIA_TREE.CREATE, read: SERVICIOS_EDUCATIVOS.MATERIA_TREE.READ, update: SERVICIOS_EDUCATIVOS.MATERIA_TREE.UPDATE |
| POST | `/api/servicios_educativos/materia-tree` | `servicios_educativos.materia_tree` | `-` | create: SERVICIOS_EDUCATIVOS.MATERIA_TREE.CREATE, read: SERVICIOS_EDUCATIVOS.MATERIA_TREE.READ, update: SERVICIOS_EDUCATIVOS.MATERIA_TREE.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/materia-tree/:id_tree` | `servicios_educativos.materia_tree` | `id_tree` | create: SERVICIOS_EDUCATIVOS.MATERIA_TREE.CREATE, read: SERVICIOS_EDUCATIVOS.MATERIA_TREE.READ, update: SERVICIOS_EDUCATIVOS.MATERIA_TREE.UPDATE |
| GET | `/api/servicios_educativos/paquetes-producto-educativo` | `servicios_educativos.paquetes_producto_educativo` | `-` | create: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.UPDATE |
| GET | `/api/servicios_educativos/paquetes-producto-educativo/:id_paquete` | `servicios_educativos.paquetes_producto_educativo` | `id_paquete` | create: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.UPDATE |
| POST | `/api/servicios_educativos/paquetes-producto-educativo` | `servicios_educativos.paquetes_producto_educativo` | `-` | create: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/paquetes-producto-educativo/:id_paquete` | `servicios_educativos.paquetes_producto_educativo` | `id_paquete` | create: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO.UPDATE |
| GET | `/api/servicios_educativos/producto-educativo` | `servicios_educativos.producto_educativo` | `-` | create: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.UPDATE |
| GET | `/api/servicios_educativos/producto-educativo/:id_producto_educativo` | `servicios_educativos.producto_educativo` | `id_producto_educativo` | create: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.UPDATE |
| POST | `/api/servicios_educativos/producto-educativo` | `servicios_educativos.producto_educativo` | `-` | create: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.UPDATE |
| PUT/PATCH | `/api/servicios_educativos/producto-educativo/:id_producto_educativo` | `servicios_educativos.producto_educativo` | `id_producto_educativo` | create: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.CREATE, read: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.READ, update: SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.UPDATE |
| GET | `/api/societario/clase-titulo` | `societario.clase_titulo` | `-` | create: SOCIETARIO.CLASE_TITULO.CREATE, read: SOCIETARIO.CLASE_TITULO.READ, update: SOCIETARIO.CLASE_TITULO.UPDATE |
| GET | `/api/societario/clase-titulo/:id_clase_titulo` | `societario.clase_titulo` | `id_clase_titulo` | create: SOCIETARIO.CLASE_TITULO.CREATE, read: SOCIETARIO.CLASE_TITULO.READ, update: SOCIETARIO.CLASE_TITULO.UPDATE |
| POST | `/api/societario/clase-titulo` | `societario.clase_titulo` | `-` | create: SOCIETARIO.CLASE_TITULO.CREATE, read: SOCIETARIO.CLASE_TITULO.READ, update: SOCIETARIO.CLASE_TITULO.UPDATE |
| PUT/PATCH | `/api/societario/clase-titulo/:id_clase_titulo` | `societario.clase_titulo` | `id_clase_titulo` | create: SOCIETARIO.CLASE_TITULO.CREATE, read: SOCIETARIO.CLASE_TITULO.READ, update: SOCIETARIO.CLASE_TITULO.UPDATE |
| GET | `/api/societario/dividendo` | `societario.dividendo` | `-` | create: SOCIETARIO.DIVIDENDO.CREATE, read: SOCIETARIO.DIVIDENDO.READ, update: SOCIETARIO.DIVIDENDO.UPDATE |
| GET | `/api/societario/dividendo/:id_dividendo` | `societario.dividendo` | `id_dividendo` | create: SOCIETARIO.DIVIDENDO.CREATE, read: SOCIETARIO.DIVIDENDO.READ, update: SOCIETARIO.DIVIDENDO.UPDATE |
| POST | `/api/societario/dividendo` | `societario.dividendo` | `-` | create: SOCIETARIO.DIVIDENDO.CREATE, read: SOCIETARIO.DIVIDENDO.READ, update: SOCIETARIO.DIVIDENDO.UPDATE |
| PUT/PATCH | `/api/societario/dividendo/:id_dividendo` | `societario.dividendo` | `id_dividendo` | create: SOCIETARIO.DIVIDENDO.CREATE, read: SOCIETARIO.DIVIDENDO.READ, update: SOCIETARIO.DIVIDENDO.UPDATE |
| GET | `/api/societario/dividendo-pago` | `societario.dividendo_pago` | `-` | create: SOCIETARIO.DIVIDENDO_PAGO.CREATE, read: SOCIETARIO.DIVIDENDO_PAGO.READ, update: SOCIETARIO.DIVIDENDO_PAGO.UPDATE |
| GET | `/api/societario/dividendo-pago/:id_dividendo_pago` | `societario.dividendo_pago` | `id_dividendo_pago` | create: SOCIETARIO.DIVIDENDO_PAGO.CREATE, read: SOCIETARIO.DIVIDENDO_PAGO.READ, update: SOCIETARIO.DIVIDENDO_PAGO.UPDATE |
| POST | `/api/societario/dividendo-pago` | `societario.dividendo_pago` | `-` | create: SOCIETARIO.DIVIDENDO_PAGO.CREATE, read: SOCIETARIO.DIVIDENDO_PAGO.READ, update: SOCIETARIO.DIVIDENDO_PAGO.UPDATE |
| PUT/PATCH | `/api/societario/dividendo-pago/:id_dividendo_pago` | `societario.dividendo_pago` | `id_dividendo_pago` | create: SOCIETARIO.DIVIDENDO_PAGO.CREATE, read: SOCIETARIO.DIVIDENDO_PAGO.READ, update: SOCIETARIO.DIVIDENDO_PAGO.UPDATE |
| GET | `/api/societario/emision-titulo` | `societario.emision_titulo` | `-` | create: SOCIETARIO.EMISION_TITULO.CREATE, read: SOCIETARIO.EMISION_TITULO.READ, update: SOCIETARIO.EMISION_TITULO.UPDATE |
| GET | `/api/societario/emision-titulo/:id_emision` | `societario.emision_titulo` | `id_emision` | create: SOCIETARIO.EMISION_TITULO.CREATE, read: SOCIETARIO.EMISION_TITULO.READ, update: SOCIETARIO.EMISION_TITULO.UPDATE |
| POST | `/api/societario/emision-titulo` | `societario.emision_titulo` | `-` | create: SOCIETARIO.EMISION_TITULO.CREATE, read: SOCIETARIO.EMISION_TITULO.READ, update: SOCIETARIO.EMISION_TITULO.UPDATE |
| PUT/PATCH | `/api/societario/emision-titulo/:id_emision` | `societario.emision_titulo` | `id_emision` | create: SOCIETARIO.EMISION_TITULO.CREATE, read: SOCIETARIO.EMISION_TITULO.READ, update: SOCIETARIO.EMISION_TITULO.UPDATE |
| GET | `/api/societario/tenencia` | `societario.tenencia` | `-` | create: SOCIETARIO.TENENCIA.CREATE, read: SOCIETARIO.TENENCIA.READ, update: SOCIETARIO.TENENCIA.UPDATE |
| GET | `/api/societario/tenencia/:id_tenencia` | `societario.tenencia` | `id_tenencia` | create: SOCIETARIO.TENENCIA.CREATE, read: SOCIETARIO.TENENCIA.READ, update: SOCIETARIO.TENENCIA.UPDATE |
| POST | `/api/societario/tenencia` | `societario.tenencia` | `-` | create: SOCIETARIO.TENENCIA.CREATE, read: SOCIETARIO.TENENCIA.READ, update: SOCIETARIO.TENENCIA.UPDATE |
| PUT/PATCH | `/api/societario/tenencia/:id_tenencia` | `societario.tenencia` | `id_tenencia` | create: SOCIETARIO.TENENCIA.CREATE, read: SOCIETARIO.TENENCIA.READ, update: SOCIETARIO.TENENCIA.UPDATE |
| GET | `/api/societario/titular` | `societario.titular` | `-` | create: SOCIETARIO.TITULAR.CREATE, read: SOCIETARIO.TITULAR.READ, update: SOCIETARIO.TITULAR.UPDATE |
| GET | `/api/societario/titular/:id_titular` | `societario.titular` | `id_titular` | create: SOCIETARIO.TITULAR.CREATE, read: SOCIETARIO.TITULAR.READ, update: SOCIETARIO.TITULAR.UPDATE |
| POST | `/api/societario/titular` | `societario.titular` | `-` | create: SOCIETARIO.TITULAR.CREATE, read: SOCIETARIO.TITULAR.READ, update: SOCIETARIO.TITULAR.UPDATE |
| PUT/PATCH | `/api/societario/titular/:id_titular` | `societario.titular` | `id_titular` | create: SOCIETARIO.TITULAR.CREATE, read: SOCIETARIO.TITULAR.READ, update: SOCIETARIO.TITULAR.UPDATE |
| GET | `/api/societario/transferencia-titulo` | `societario.transferencia_titulo` | `-` | create: SOCIETARIO.TRANSFERENCIA_TITULO.CREATE, read: SOCIETARIO.TRANSFERENCIA_TITULO.READ, update: SOCIETARIO.TRANSFERENCIA_TITULO.UPDATE |
| GET | `/api/societario/transferencia-titulo/:id_transferencia` | `societario.transferencia_titulo` | `id_transferencia` | create: SOCIETARIO.TRANSFERENCIA_TITULO.CREATE, read: SOCIETARIO.TRANSFERENCIA_TITULO.READ, update: SOCIETARIO.TRANSFERENCIA_TITULO.UPDATE |
| POST | `/api/societario/transferencia-titulo` | `societario.transferencia_titulo` | `-` | create: SOCIETARIO.TRANSFERENCIA_TITULO.CREATE, read: SOCIETARIO.TRANSFERENCIA_TITULO.READ, update: SOCIETARIO.TRANSFERENCIA_TITULO.UPDATE |
| PUT/PATCH | `/api/societario/transferencia-titulo/:id_transferencia` | `societario.transferencia_titulo` | `id_transferencia` | create: SOCIETARIO.TRANSFERENCIA_TITULO.CREATE, read: SOCIETARIO.TRANSFERENCIA_TITULO.READ, update: SOCIETARIO.TRANSFERENCIA_TITULO.UPDATE |
# Endpoints batch y contabilidad avanzada

## Batch genérico por recurso

Los módulos CRUD ahora aceptan creación y actualización múltiple en batch. La operación se ejecuta de forma transaccional: si un item falla, se revierte todo el lote.

### Crear múltiples registros

```http
POST /api/{modulo}/{recurso}/batch
X-Session-Token: <sessionToken>
Content-Type: application/json
```

Payload permitido como objeto:

```json
{
  "items": [
    { "campo_1": "valor 1" },
    { "campo_1": "valor 2" }
  ]
}
```

También se acepta arreglo directo:

```json
[
  { "campo_1": "valor 1" },
  { "campo_1": "valor 2" }
]
```

Respuesta esperada:

```json
{
  "success": true,
  "message": "2 registro(s) de departamento creados correctamente.",
  "data": [],
  "count": 2
}
```

### Actualizar múltiples registros

```http
PATCH /api/{modulo}/{recurso}/batch
X-Session-Token: <sessionToken>
Content-Type: application/json
```

Payload recomendado:

```json
{
  "items": [
    {
      "ids": { "id_departamento": 1 },
      "data": { "descripcion": "Actualizado desde batch" }
    },
    {
      "ids": { "id_departamento": 2 },
      "data": { "descripcion": "Actualizado desde batch" }
    }
  ]
}
```

También se permite enviar PK y datos en el mismo objeto:

```json
{
  "items": [
    { "id_departamento": 1, "descripcion": "Actualizado desde batch" },
    { "id_departamento": 2, "descripcion": "Actualizado desde batch" }
  ]
}
```

## Crear transacción contable con movimientos en batch

Crea un asiento contable y sus movimientos de cuenta en una sola transacción SQL. Si un movimiento falla, no se crea nada.

```http
POST /api/contabilidad/transaccion/con-movimientos
X-Session-Token: <sessionToken>
Content-Type: application/json
```

Payload mínimo:

```json
{
  "transaccion": {
    "tipo_transaccion": "GENERAL",
    "fecha_transaccion": "2026-06-21",
    "sub_tipo_transaccion": "ASIENTO_MANUAL",
    "glosa": "Asiento contable manual de prueba"
  },
  "movimientos": [
    {
      "id_cuenta": 5,
      "debe": 150,
      "haber": 0
    },
    {
      "id_cuenta": 6,
      "debe": 0,
      "haber": 150
    }
  ]
}
```

Validaciones:

- `transaccion.tipo_transaccion` es obligatorio.
- `movimientos` debe tener al menos 2 items.
- Cada movimiento debe tener `id_cuenta`.
- `debe` y `haber` no pueden ser negativos.
- Un movimiento no puede tener `debe` y `haber` positivos al mismo tiempo.
- El total del debe debe ser igual al total del haber.

Respuesta esperada:

```json
{
  "success": true,
  "message": "Transacción registrada correctamente con movimientos de cuenta en batch.",
  "data": {
    "transaccion": {
      "id_transaccion": 10,
      "tipo_transaccion": "GENERAL"
    },
    "movimientos": [
      {
        "id_movimiento": 20,
        "id_transaccion": 10,
        "id_cuenta": 5,
        "debe": 150,
        "haber": 0
      },
      {
        "id_movimiento": 21,
        "id_transaccion": 10,
        "id_cuenta": 6,
        "debe": 0,
        "haber": 150
      }
    ],
    "totales": {
      "debe": 150,
      "haber": 150
    }
  }
}
```

## Revertir asiento contable

Dado un asiento/transacción existente, crea un nuevo asiento reverso con los mismos movimientos invertidos: lo que estaba en debe pasa a haber y lo que estaba en haber pasa a debe.

```http
POST /api/contabilidad/transaccion/{id_transaccion}/revert
X-Session-Token: <sessionToken>
Content-Type: application/json
```

Payload mínimo:

```json
{
  "motivo": "Corrección de registro contable",
  "fecha_transaccion": "2026-06-21"
}
```

También se puede mandar glosa personalizada:

```json
{
  "glosa": "Reversión por error en asiento original",
  "fecha_transaccion": "2026-06-21"
}
```

Respuesta esperada:

```json
{
  "success": true,
  "message": "Asiento revertido correctamente con movimientos inversos.",
  "data": {
    "asiento_original": {
      "id_transaccion": 3
    },
    "asiento_reverso": {
      "id_transaccion": 11,
      "sub_tipo_transaccion": "REVERSO"
    },
    "movimientos_reverso": [
      {
        "id_cuenta": 5,
        "debe": 0,
        "haber": 150
      },
      {
        "id_cuenta": 6,
        "debe": 150,
        "haber": 0
      }
    ],
    "totales": {
      "debe": 150,
      "haber": 150
    }
  }
}
```

Notas:

- No modifica físicamente el asiento original.
- Crea una nueva transacción con `sub_tipo_transaccion = 'REVERSO'`.
- Mantiene referencias contextuales del asiento original cuando existan.
- Valida que el asiento original tenga movimientos activos.
- Valida que la reversión quede balanceada.

---

# Endpoint especializado: Parte de clases pasadas a venta contable

Este bloque es el contrato recomendado para ajustar el frontend a la pantalla tipo tabla del formulario físico **PARTE DE CLASES PASADAS**.

## Registrar una sola fila

```http
POST /api/contabilidad/venta-clase/registrar
```

## Registrar varias filas desde tabla frontend

```http
POST /api/contabilidad/venta-clase/registrar-batch
```

## Clases que ya estaban registradas

- Si la fila coincide con una clase registrada y sin cobrar (alumno, tutor, inicio y fin), se cobra esa y no se crea otra. `clase_por_hora` trae la existente y `warnings` lo avisa. Anular la venta no anula esa clase.
- Si se cruza sin coincidir → 409 `CLASE_YA_REGISTRADA`, `error.field = "hora_ingreso"`; el mensaje dice qué clase es.
- Si ya está cobrada → 409 `CLASE_YA_COBRADA`.
- `clase-por-hora` aplica la misma regla al crear o mover una clase (`error.field = "hora_llegada"`).

## Headers

```http
Content-Type: application/json
X-Session-Token: <sessionToken>
```

## Payload batch recomendado

```json
{
  "fecha": "2026-06-25",
  "items": [
    {
      "hora_ingreso": "08:00",
      "hora_salida": "10:00",
      "id_estudiante": 15,
      "nombre_estudiante": "Juan Perez",
      "id_tutor": 3,
      "nombre_tutor": "Tutor Demo",
      "id_aula": 1,
      "id_materia_tree": 7,
      "id_producto_educativo": 2,
      "materia": "Matemáticas",
      "tema": "Funciones",
      "subtema": "Función cuadrática",
      "motivo_clase": "Nivelación",
      "efectivo": 50,
      "qr": 0,
      "cxc": 0,
      "paquete": 0,
      "situacion_base": "CLASE_PASADA"
    }
  ]
}
```

## Respuesta exitosa

```json
{
  "success": true,
  "message": "1 venta(s) de clase registradas correctamente con detalle y asiento contable.",
  "data": {
    "count": 1,
    "monto_total": 50,
    "registros": [
      {
        "venta_clase_registro": {},
        "clase_por_hora": {},
        "transaccion": {},
        "detalle_venta": {},
        "movimientos": [],
        "totales": {
          "debe": 50,
          "haber": 50
        },
        "warnings": []
      }
    ]
  }
}
```

## CRUD de historial

```http
GET /api/contabilidad/venta-clase-registro?page=1&limit=20&orderBy=id_venta_clase_registro&orderDir=DESC
GET /api/contabilidad/venta-clase-registro/:id_venta_clase_registro
PATCH /api/contabilidad/venta-clase-registro/:id_venta_clase_registro
```

## Documento completo

Ver también:

```txt
docs/endpoints/venta-clase-frontend-contract.md
```

---

## Cuentas operativas y cuentas por estudiante/tutor

Documento de contrato frontend:

```txt
docs/endpoints/cuentas-operativas-persona.md
```

Endpoints nuevos:

```http
GET   /api/contabilidad/configuracion-cuenta-operativa
POST  /api/contabilidad/configuracion-cuenta-operativa
PATCH /api/contabilidad/configuracion-cuenta-operativa/:id_configuracion_cuenta
POST  /api/contabilidad/configuracion-cuenta-operativa/batch
PATCH /api/contabilidad/configuracion-cuenta-operativa/batch
```

Regla nueva para `venta-clase`:

```txt
efectivo -> cuenta configurada CANAL_COBRO_EFECTIVO
qr       -> cuenta configurada CANAL_COBRO_QR
cxc      -> cuenta asignada ESTUDIANTE_CXC del estudiante
paquete  -> cuenta asignada ESTUDIANTE_PAQUETE_DIFERIDO del estudiante
```

---

## Seed académico para frontend

Documento de referencia:

```txt
docs/db/seed-catalogos-academicos-scz.md
```

Migración agregada:

```txt
docs/db/migrations/007_seed_catalogos_academicos_scz.sql
```

Endpoints que quedan alimentados por este seed:

```http
GET /api/servicios_educativos/materia-tree
GET /api/personas/unidad-educativa
GET /api/servicios_educativos/producto-educativo
```

Filtros útiles:

```http
GET /api/servicios_educativos/materia-tree?nombre=Matemáticas
GET /api/servicios_educativos/materia-tree?nombre=Física
GET /api/servicios_educativos/materia-tree?nombre=Química
GET /api/personas/unidad-educativa?categoria=privada
GET /api/personas/unidad-educativa?categoria=fiscal
GET /api/servicios_educativos/producto-educativo?tipo_producto=CLASE_POR_HORA
GET /api/servicios_educativos/producto-educativo?tipo_producto=CURSO
```

Nota: `materia_tree` ahora permite varias filas por materia, usando unicidad por `(nombre, tema, subtema)`.

---

# Corrección frontend: alias de aulas

El frontend puede usar directamente:

```http
GET /api/infraestructura/aula
```

Este endpoint es un alias lógico de:

```http
GET /api/infraestructura/espacio?tipo=AULA
```

La tabla real sigue siendo:

```sql
infraestructura.espacio
```

El alias fuerza `tipo=AULA`, por lo que no devuelve salas.

Documento principal para frontend:

```txt
docs/frontend/FRONTEND_CONTRATO_CPA_ULTRA_DETALLADO.md
```


## Nuevos endpoints: borradores y archivos independientes

### Borradores

- `GET /api/administracion/registro-borrador`
- `GET /api/administracion/registro-borrador/:id_borrador`
- `POST /api/administracion/registro-borrador`
- `PATCH /api/administracion/registro-borrador/:id_borrador`
- `POST /api/administracion/registro-borrador/batch`
- `POST /api/administracion/registro-borrador/batch/validate`
- `POST /api/administracion/registro-borrador/batch/process`

### Archivos independientes

- `GET /api/contabilidad/archivo`
- `GET /api/contabilidad/archivo/:id_archivo`
- `POST /api/contabilidad/archivo`
- `POST /api/contabilidad/archivo/registrar`
- `PATCH /api/contabilidad/archivo/:id_archivo`

### Asociación archivo-transacción

- `GET /api/contabilidad/archivo-transaccion`
- `GET /api/contabilidad/archivo-transaccion/:id_archivo_transaccion`
- `POST /api/contabilidad/archivo-transaccion`
- `POST /api/contabilidad/archivo-transaccion/registrar`
- `PATCH /api/contabilidad/archivo-transaccion/:id_archivo_transaccion`

Ver detalle en `docs/endpoints/borradores-y-archivos.md`.

## Reportería contable PowerBI

```http
GET /api/reporteria/contabilidad/powerbi-movimientos?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&fechaCorte=YYYY-MM-DD
```

Fuente única: `contabilidad.v_powerbi_contable_movimiento`.

El endpoint devuelve movimientos hasta `fechaCorte` y metadata con cuentas de efectivo, QR y equivalentes al disponible para que el frontend cuadre Flujo de Caja sin hardcodear cuentas.

Ver contrato completo en:

```txt
docs/endpoints/reporteria-contable-powerbi.md
```

## Cierre de caja

| Ruta | Permiso | Uso |
| --- | --- | --- |
| `GET /api/caja/cierres/dia?fecha=` | `CAJA.MIS_VENTAS.VER` | Lo esperado y lo ya cerrado de un día, por tienda |
| `POST /api/caja/cierres` | `CAJA.MI_CIERRE.CERRAR` | Cerrar: `efectivo_contado`, y si hace falta `fondo_cambio`, `fecha`, `id_tienda`, `motivo_diferencia` |
| `GET /api/caja/paquetes`, `/:id` | `CAJA.MIS_VENTAS.VER` | Los paquetes de horas que vendí y en qué van |
| `GET /api/caja/cierres`, `/:id` | `CAJA.MIS_VENTAS.VER` | Mis cierres |
| `GET /api/cierres-caja`, `/:id` | `CAJA.CIERRES.VER` | Los de todos |
| `GET /api/cierres-caja/sin-cerrar` | `CAJA.CIERRES.VER` | Cajas con movimientos y sin cerrar, por día |
| `POST /api/cierres-caja/:id/revisar` | `CAJA.CIERRES.REVISAR` | Marcar revisado |
| `POST /api/cierres-caja/:id/reabrir` | `CAJA.CIERRES.REABRIR` | Reabrir, con `motivo`. Solo Dirección |

Reglas y punto de unión con contabilidad: `src/modules/caja/README.md`.

## Punto de venta de productos de tienda

Endpoints que consume el módulo de cajero.

```http
GET  /api/inventario/catalogo-tienda?limit=200&search=&soloConStock=true
POST /api/contabilidad/venta-producto/registrar
```

Permisos: `INVENTARIO.CATALOGO_TIENDA.READ` y `CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR`.

Confirmar una venta escribe, en una sola transacción SQL, la transacción contable,
el detalle por línea, la cabecera de venta, la salida de inventario por lote y el
asiento (cobro + costo de venta). Cualquier fallo revierte todo.

Ver contrato completo en:

```txt
docs/endpoints/venta-producto-tienda.md
docs/db/venta-producto-tienda.md
```

## Gestión contable: apertura, cierre y reapertura

Rutas bajo `/api/contabilidad/gestiones`. Las marcadas con 🔑 exigen `Idempotency-Key`.

| Ruta | Permiso | Para qué |
|---|---|---|
| `GET /`, `/sugerida`, `/:id` | `CONTABILIDAD.GESTION.READ` | Gestiones, fechas que se proponen y detalle con sus meses |
| `POST /`, `PUT /:id` | `CONTABILIDAD.GESTION.GESTIONAR` | Crear o cambiar fechas |
| `GET /:id/apertura`, `/exportar` | `CONTABILIDAD.GESTION.READ` | Balance de apertura, en pantalla o Excel |
| 🔑 `PUT /:id/apertura` | `CONTABILIDAD.GESTION.GESTIONAR` | Corregir la primera apertura, mientras no se cierre un mes |
| `GET /:id/ajustes`, 🔑 `POST` | `READ` / `GESTIONAR` | Ajustes de fin de año |
| `GET /:id/control`, `POST /:id/control/:codigo` | `READ` / `GESTIONAR` | Lista de control y puntos que confirma el contador |
| `GET /:id/previa` | `CONTABILIDAD.GESTION.READ` | Asientos que haría el cierre. No escribe |
| 🔑 `POST /:id/cerrar` | `CONTABILIDAD.GESTION.CERRAR` | Cierre de resultados y balance, apertura y traslado, todo o nada |
| 🔑 `POST /:id/reabrir` | `CONTABILIDAD.GESTION.REABRIR` | Revertir el paquete, con `motivo`. Solo Dirección |
| `GET /:id/cierres`, `/balance-cierre`, `/balance-cierre/exportar` | `CONTABILIDAD.GESTION.READ` | Cierres hechos y balance de cierre |

Los reportes contables aceptan `idGestion` y no se vacían al cerrar. Los impuestos no se calculan: los registra el contador como ajuste.

## Conciliación de banco y QR

Rutas bajo `/api/contabilidad/conciliacion`. Las marcadas con 🔑 exigen `Idempotency-Key`. Detalle en `src/modules/contabilidad/conciliacion/README.md`.

| Ruta | Permiso | Para qué |
|---|---|---|
| `GET /cuentas`, `/cuentas-contables`, `POST /cuentas`, `PUT /cuentas/:id` | `READ` / `GESTIONAR` | Cuentas bancarias y las cuentas del libro que reúne cada una |
| `GET` y `PUT /cuentas/:id/partidas-iniciales` | `READ` / `GESTIONAR` | Lo que quedó en camino antes del primer extracto |
| `POST /cuentas/:id/extractos/previa`, 🔑 `POST /cuentas/:id/extractos` | `GESTIONAR` | Reconocer el archivo sin guardar, y guardarlo (`archivo` y `datos`) |
| `GET /cuentas/:id/extractos`, 🔑 `POST /extractos/:id/anular` | `READ` / `GESTIONAR` | Extractos subidos |
| `GET /cuentas/:id/propuestas?vista=SEGURO` | `READ` | Seguros, probables y sin pareja, con el porqué |
| 🔑 `POST /cuentas/:id/confirmar-seguros`, `/cuentas/:id/emparejamientos`, `/emparejamientos/:id/deshacer`, `/emparejamientos/:id/deshacer-lote` | `GESTIONAR` | Confirmar y deshacer, de a uno o todo lo que se confirmó junto |
| 🔑 `POST /cuentas/:id/asientos` | `GESTIONAR` | Registrar lo que solo está en el banco |
| `GET /reglas`, `PUT /reglas/:id`, `POST /reglas/:id/eliminar` | `READ` / `GESTIONAR` | Lo aprendido |
| `GET /cuentas/:id/avisos`, `POST /cuentas/:id/avisos/visto` | `READ` / `GESTIONAR` | QR que no llegó, monto distinto, referencia repetida, posible duplicado |
| `GET /cuentas/:id/meses`, `/cuentas/:id/resumen?mes=2026-06`, 🔑 `POST /cuentas/:id/cerrar` | `READ` / `GESTIONAR` | Cuadre y cierre del mes |
| 🔑 `POST /cierres/:id/reabrir` | `REABRIR` | Con `motivo`. Dirección, y nunca quien lo cerró |

## Avisos

Bandeja, preferencias y equipos de la propia sesión (`/api/avisos`): `docs/endpoints/avisos.md`.

## Agenda

Dos puertas con las mismas formas: `/api/tutor` (solo lo propio) y `/api/agenda` (todos, según permiso).

| Ruta | Uso |
| --- | --- |
| `GET configuracion`, `GET agenda`, `GET agenda/cambios` | Catálogos y reglas, calendario por rango y novedades desde un cursor |
| `GET por-regularizar` | Clases en curso de un día anterior que nadie cerró (las cierra coordinación, con motivo) y las cerradas antes de activar los cobros (se reenvían con `corregir`) |
| `GET citas/:id`, `GET citas/:id/historial`, `GET estudiantes` | Detalle, historial y búsqueda |
| `POST citas/revisar`, `POST citas`, `PATCH citas/:id` | Vista previa, crear y cambiar (`alcance`: `ESTA`, `SIGUIENTES`, `TODAS`) |
| `POST citas/:id/reprogramar`, `/cancelar`, `POST operaciones/:id/deshacer` | Con motivo; deshacer dentro del plazo |
| `POST citas/:id/iniciar`, `/nadie-vino`, `/cierre`, `/cerrar`, `/corregir` | Dictado. Exigen `Idempotency-Key`, salvo `/cierre` |
| Solo `/api/agenda`: `POST citas/:id/volver-a-programada` | Una clase cerrada por error, sin confirmar ni liquidar, queda como si no se hubiera cerrado. Con motivo y `Idempotency-Key` |
| Solo `/api/agenda`: `POST suspensiones/revisar`, `POST suspensiones` | Paro o feriado: las clases y sesiones de un rango, y cancelarlas juntas sin cargo. La segunda exige `Idempotency-Key` y la `revision` de la primera; se deshace como cualquier operación |
| `GET` y `PUT disponibilidad`, `GET` y `POST bloqueos`, `DELETE bloqueos/:id` | Horario semanal y bloqueos |
| Solo `/api/agenda`: `POST citas/:id/registrar-dictada`, `POST citas/:id/rebajas/resolver`, `feriados`, `GET choques-previos` | Coordinación y administración |
| `GET cursos/sesiones/:id` | Ficha de una clase de curso: cómo se repite, quién vino y, solo en `/api/agenda`, quién debe ese curso |
| Solo `/api/agenda`: `PUT cursos/sesiones/:id/asistencia` | Coordinación anota la asistencia de hoy o de un día anterior |
| Solo `/api/agenda`: `GET cursos/sin-alumnos`, `POST cursos/sesiones/:id/tutor-estuvo` | Clases de curso a las que no vino nadie: coordinación responde si el tutor estuvo (se le paga completa) o no (con `motivo`, y no se paga). Exige `Idempotency-Key` |
| Solo `/api/agenda`: `POST cursos/sesiones/:id/revisar`, `/cambiar`, `/cancelar` | Mover, cambiar o cancelar una clase, las siguientes o todas (`alcance`). Las dos últimas exigen `Idempotency-Key`. Si al curso no le queda ninguna, `/cancelar` trae `matriculas_por_resolver` |
| Solo `/api/agenda`: `POST cursos/:idCurso/repeticion/revisar`, `/repeticion` | Cambiar los días del curso, alargarlo o acortarlo. La segunda exige `Idempotency-Key` |
| Solo `/api/agenda`: `GET cursos/por-terminar`, `POST cursos/:idCurso/no-repetir` | Cursos que terminan, con el grupo siguiente ya armado para `POST registros/curso`, o descartarlo |

Cerrar otro día una `clase-por-hora` sin cita exige `atraso_motivo` y la deja marcada como atrasada.

Crear un feriado o un bloqueo devuelve en `clases` las que caen ahí; no las cancela.

Dar de baja (`estado_registro`) a un tutor, un alumno o su persona, con PUT o PATCH, responde 409 `CON_CLASES_POR_DAR` si le quedan clases, con `error.clases` y `error.desde`. `confirma_con_clases: true` la hace y avisa a coordinación.

## Cobros

Bajo `/api/contabilidad`. Todo POST que mueve dinero exige `Idempotency-Key`. Vender un paquete, cobrar una deuda o devolver un saldo igual a otro de hace menos de 5 minutos responde 409 `YA_EXISTE`; `es_otra: true` lo confirma. Detalle en `src/modules/cobros/README.md`.

| Ruta | Uso |
| --- | --- |
| `GET declaraciones`, `GET declaraciones/:id`, `GET declaraciones/:id/historial` | Bandeja «Por confirmar», con el asiento propuesto |
| `PUT declaraciones/:id/recibido`, `POST declaraciones/:id/confirmar`, `/observar`, `/devolver`, `POST declaraciones/confirmar` | Contar, confirmar una o hasta 50, observar y deshacer |
| `POST declaraciones/:id/saldo-a-favor` | Pagar con lo que el alumno tenía a favor lo que quedó debiendo de esa clase |
| `GET pagos-qr`, `GET pagos-qr/:referencia`, `PUT pagos-qr/:referencia` | Un pago por QR con todo lo que se paga con él; corregir su total |
| `GET` y `POST paquetes`, `GET paquetes/catalogo`, `GET paquetes/:id`, `POST paquetes/:id/corregir`, `/retirar` | Vender paquetes por horas y corregir o retirar la venta antes de que se confirme |
| `POST paquetes/:id/confirmar`, `/observar`, `/prorrogar`, `/anular`, `POST paquetes/vencer` | Confirmar ese dinero, y lo demás que solo hace contabilidad |
| `GET deudas`, `GET deudas/:id`, `POST deudas/:id/cobros` | Deudas por antigüedad, estado de cuenta con el saldo a favor, y pagos parciales |
| `GET rendicion`, `GET rendicion/:id`, `POST rendicion/:id/cobros` | Efectivo en manos de cada tutor y faltantes |
| `GET recibos/:id`, `POST recibos/:id/anular` | Recibos de cobro |
| `POST deudas/:id/devoluciones`, `GET devoluciones/:id`, `POST devoluciones/:id/anular` | Devolver en efectivo el saldo a favor de un alumno, y anularlo |
| `GET` y `POST liquidaciones`, `POST liquidaciones/previa`, `POST liquidaciones/:id/aprobar`, `/pagar`, `/anular` | Pago a tutores |
| `GET rebajas` | Rebajas por tutor: cuánto, quién, por qué y lo que falta autorizar |
| `GET cobranza`, `GET cuadre` | Resumen y auxiliares contra el mayor |

`PUT /api/{agenda,tutor}/citas/:id/descuentos`: precio acordado con un alumno antes de cerrar; hasta el límite rige ya y lo que pasa lo autoriza otra persona; al cerrar, `total_acordado` por alumno. Motivos en `/api/servicios_educativos/motivo-rebaja`.

`GET /api/tutor/efectivo`: lo que el tutor tiene por rendir.
