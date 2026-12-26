# Tareas guiadas: `/api/registros`

Cada `POST` guarda varias fichas relacionadas en una sola transacción: o queda todo o no queda nada. Todas exigen
`Idempotency-Key` (sin ella, `400`); repetir el envío con la misma clave devuelve el primer resultado y no duplica.

La ruta pide el permiso principal. Si además crea otra cosa, esa parte pide el suyo y responde `403 SIN_PERMISO` sin
guardar nada. Los errores nombran el campo con su ruta (`responsables.0.telefono`).

| Método | Ruta                                | Permiso                                             | Además, según lo que se envíe                                                               |
| ------ | ----------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| GET    | `/api/registros/personas-parecidas` | `PERSONAS.ESTUDIANTE.REGISTRAR`                     | solo muestra a quien ya puede verse                                                         |
| POST   | `/api/registros/estudiante`         | `PERSONAS.ESTUDIANTE.REGISTRAR`                     | `ESTUDIANTE_PADRE.CREATE`, `PERSONA_PADRE.CREATE`, `UNIDAD_EDUCATIVA.CREATE`                |
| POST   | `/api/registros/responsable`        | `PERSONAS.ESTUDIANTE_PADRE.CREATE`                  | `PERSONA_PADRE.CREATE`                                                                      |
| POST   | `/api/registros/tutor`              | `PERSONAS.TUTOR.REGISTRAR`                          | `USUARIO.REGISTRAR` y poder dar el rol                                                      |
| POST   | `/api/registros/personal`           | `ADMINISTRACION.EMPLEADO.REGISTRAR`                 | `EMPLEADO_POSICION_PAGO.CREATE`                                                             |
| GET    | `/api/registros/cursos`             | `SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE`     |                                                                                             |
| POST   | `/api/registros/curso`              | `SERVICIOS_EDUCATIVOS.CURSO_VERSION.CREATE`         | `HORARIOS.CREATE`, `CLASE_CURSO.CREATE`, `PRODUCTO_EDUCATIVO.CREATE`                        |
| POST   | `/api/registros/matricula`          | `SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE`     |                                                                                             |
| GET    | `/api/registros/existencias`        | `INVENTARIO.BIEN_LOTE.CREATE`                       | |
| POST   | `/api/registros/compra`             | `INVENTARIO.BIEN_LOTE.CREATE`                       | `BIEN.CREATE`, `PROVEEDOR.CREATE`, `MOVIMIENTO_DETALLE.CREATE` (productos que no usan lote) |
| POST   | `/api/registros/ajuste-existencias` | `INVENTARIO.MOVIMIENTO_DETALLE.CREATE`              |                                                                                             |
| POST   | `/api/registros/proveedor`          | `PERSONAS.PROVEEDOR.CREATE`                         |                                                                                             |
| GET    | `/api/registros/deudas`             | `DEUDA.DEUDA.READ`                                  |                                                                                             |
| POST   | `/api/registros/deuda`              | `DEUDA.DEUDA.CREATE`                                |                                                                                             |
| POST   | `/api/registros/deuda/:id/cuota`    | `DEUDA.PAGO.CREATE`                                 |                                                                                             |
| POST   | `/api/registros/aula`               | `INFRAESTRUCTURA.ESPACIO.CREATE`                    | `EDIFICIO.CREATE`, `SUCURSAL.CREATE`                                                        |

## Reglas

- **Personas.** `{ id_persona }` usa a quien ya está; `{ nombres, apellidos, telefono, … }` crea. Si el nombre (sin
  tildes, mayúsculas, signos ni orden) o el correo coinciden con alguien, responde `409 PERSONA_PARECIDA`; se confirma con
  `es_otra_persona: true`.
- **Pago del tutor.** Sin `tutor.pago_por_hora` rige el pago general. Fijar uno propio exige
  `SERVICIOS_EDUCATIVOS.TARIFA_CLASE.UPDATE`. La respuesta trae el que se aplica.
- **Clave temporal.** Se devuelve solo en el envío que creó el acceso. No se guarda: en una repetición no viene y se
  restablece desde Accesos.
- **Curso.** Crea el grupo —guardado con su curso delante: «Nivelación · Marzo 2027»—, su horario semanal y todas sus clases. Si el tutor o el aula ya tienen otra clase, de
  curso, agendada o por hora, o un bloqueo a esa hora, `409 HORARIO_OCUPADO`. Los feriados vuelven en `avisos`. Un grupo con el mismo curso, fechas y horas responde
  `409 YA_EXISTE` en `grupo`: se envía con un nombre que lo distinga.
- **Matrícula.** Respeta el cupo del curso (`409 SIN_CUPO`). Quien se había retirado vuelve con su misma inscripción.
- **Repetidos.** Una compra o una deuda igual a otra responde `409 YA_EXISTE` en `es_otra`; se confirma con
  `es_otra: true`.
- **Dos personas a la vez.** `deuda/:id/cuota` acepta `cuotas_vistas` y `empleado-registro-pago/registrar`, `pagos_vistos`:
  lo que veía quien paga. Si ya no coincide, `409 DEUDA_CAMBIO` o `409 PAGOS_CAMBIARON`. Sin el dato no se compara.
- **Compra.** Suma existencias y su costo. No registra el gasto en caja ni en contabilidad.
- **Conteo.** Se envía lo contado (`contadas`) y lo que mostraba el sistema (`segun_sistema`). Si las existencias
  cambiaron entre tanto, `409 EXISTENCIAS_CAMBIARON`.
- **Deudas.** La cuota propuesta es una ayuda; manda lo que diga el banco. El capital pagado nunca supera el saldo. Ni la
  deuda ni la cuota generan asiento.
