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
| POST | `/api/registros/matricula` | `SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE` | `DESCUENTO.ACORDAR` si el total es menor que el precio |
| GET | `/api/registros/matricula/opciones` | `SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE` | |
| GET | `/api/registros/matriculas` y `/:id` | `SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.READ` | |
| POST | `/api/registros/matriculas/:id/cobro`, `corregir-cobro`, `cambiar-grupo`, `anular`, `baja` | `SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE` | anular con el cobro ya confirmado: `CONTABILIDAD.TRANSACCION.REVERT` |
| POST | `/api/registros/matriculas/:id/rebaja`, `sin-cobro` | `SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR` | |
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
  `repeticion: {cada_semanas: 1..8, termina: {fecha} | {tras: 1..300}}` reemplaza a `fecha_fin`: la semana empieza en lunes y se cuenta desde la de `fecha_inicio`, y `tras` son
  clases reales, sin contar las fechas de `sin_clases`. Sin ella, cada semana hasta `fecha_fin`. `repite_a` dice de qué grupo es el siguiente; cada grupo tiene uno solo.
- **Matrícula en proporción.** Si el curso ya empezó, o se canceló antes de terminar, `opciones?id_estudiante&id_curso_version` y
  `matriculas/:id` traen `proporcional` con lo que le corresponde. Rige solo si el cobro lleva `proporcional: true`.
- **Cambiar de grupo.** Mismo curso y mismo precio: es la misma matrícula, con su mismo cobro. Si no, `422 OTRO_CURSO_O_PRECIO`.
- **Matrícula.** Respeta el cupo del curso (`409 SIN_CUPO`). Quien se había retirado vuelve con su misma inscripción.
  Exige `cobro`: el total acordado y con qué se paga (`efectivo`, `qr` con `referencia_qr`, `saldo_a_favor`, `debe`), que deben sumar el total. Nace una declaración `DC-` de origen
  `MATRICULA` que confirma contabilidad. Un curso sin precio responde `422 CURSO_SIN_PRECIO`; con precio 0 no hay cobro. Las matrículas anteriores quedan «sin cobro registrado».
- **Compra.** `destino` decide la cuenta: `VENTA` entra a existencias al costo con el que después sale en la venta, `USO` es gasto y `ACTIVO` es
  mobiliario o equipo (`clasificacion`, de `GET compra/opciones`). `efectivo`, `banco` y `por_pagar` suman `costo_total` (`422 PAGO_NO_CUADRA`). Lo
  que se cuenta y es para usar entra sin valor: ya es gasto.
- **Efectivo de una caja.** Con `caja` (`id_cajero`, `id_tienda`) el pago se descuenta del cierre de esa caja. Si ya estaba cerrada, queda como
  movimiento posterior y la respuesta trae `caja_cerrada: true`.
- **Proveedores.** `GET por-pagar` dice cuánto se debe a cada uno. `POST proveedor/:id/pago` cubre la compra elegida o las más antiguas, sin pasar
  del saldo (`409 MAYOR_AL_SALDO`). Baja la cuenta en la que quedó cada compra, aunque después se haya configurado otra.
- **Repetidos.** Una compra o una deuda igual a otra responde `409 YA_EXISTE` en `es_otra`; se confirma con
  `es_otra: true`.
- **Dos personas a la vez.** `deuda/:id/cuota` acepta `cuotas_vistas` y `empleado-registro-pago/registrar`, `pagos_vistos`:
  lo que veía quien paga. Si ya no coincide, `409 DEUDA_CAMBIO` o `409 PAGOS_CAMBIARON`. Sin el dato no se compara.
- **Conteo.** Se envía lo contado (`contadas`) y lo que mostraba el sistema (`segun_sistema`). Si las existencias
  cambiaron entre tanto, `409 EXISTENCIAS_CAMBIARON`. Pide `motivo`; la diferencia genera su asiento al costo.
- **Deudas.** La cuota propuesta es una ayuda; manda lo que diga el banco. El capital pagado nunca supera el saldo.
  `motivo`: `PRESTAMO` (entra a `medio`), `COMPRA_CREDITO` (va a su `clasificacion`) o `SALDO_APERTURA`, que ya está en los libros y no se
  contabiliza otra vez. La cuota separa capital, interés y cargos.
- **Anular.** `POST documentos/:tipo/:id/anular` revierte asiento, existencias, deuda y caja juntos; da igual pedirlo desde el asiento. Si la mercadería
  ya se vendió, `409 EXISTENCIAS_USADAS` dice qué hacer.
- **Registros sin asiento.** Lo anterior no se contabiliza solo: `GET sin-asiento` lo lista y contabilidad decide. `GET inventario-y-mayor` explica la
  diferencia entre el valor del inventario y su cuenta. `en_otra_cuenta`: a un producto se le cambió la cuenta después de comprarlo.
