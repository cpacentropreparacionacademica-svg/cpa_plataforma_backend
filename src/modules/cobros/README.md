# Cobros

De lo que el tutor declara al cerrar una clase hasta el asiento, la deuda, el paquete y el pago al tutor. Rutas en Swagger (`/api/contabilidad/declaraciones`, `paquetes`, `deudas`, `rendicion`, `recibos`, `liquidaciones`, `cobranza`, `cuadre`).

## Quién guarda qué

| Tabla                                     | Verdad que guarda                                                                                                      |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `transaccion` y sus movimientos           | El dinero. Todo saldo sale de aquí                                                                                     |
| `asiento_numero`                          | Número correlativo de cada asiento (`AS-2027-0001`). Lo pone la base                                                   |
| `partida_abierta`                         | Qué se debe de cada documento: alumnos, tutores y honorarios. La derivan triggers de los movimientos; nadie la escribe |
| `declaracion_cobro`, `_alumno`, `_evento` | Lo declarado, por versión, y su historial. Las versiones anteriores no se tocan                                        |
| `paquete_alumno`, `paquete_movimiento`    | Horas compradas y su kardex en minutos y en bolivianos                                                                 |
| `prepago_sin_horas`                       | Prepago anterior que no compró horas                                                                                   |
| `recibo_cobro`                            | Cobro de una deuda o entrega de un faltante                                                                            |
| `pago_tutor`, `pago_tutor_detalle`        | Liquidación y sus clases. `vigente` impide pagar una clase dos veces                                                   |
| `referencia_qr`                           | Cada comprobante de QR respalda un solo documento                                                                      |

## El asiento de una clase

`dominio/asiento-declaracion.ts` arma las líneas. La vista previa y la confirmación usan la misma función.

| Debe                                    | Haber                             |
| --------------------------------------- | --------------------------------- |
| Caja: efectivo **recibido**             | Ingreso por clases                |
| Banco: QR                               | Sobrante de caja, si llegó de más |
| Paquetes del alumno: costo de sus horas |                                   |
| Por cobrar al alumno: lo que debe       |                                   |
| Por cobrar al tutor: efectivo faltante  |                                   |
| Descuentos                              |                                   |

Con paquete, el ingreso es lo que costaron esas horas, no la tarifa del día: así el prepago llega a cero cuando se acaban los minutos.

## Reglas

- Cobrar de menos es deuda. La rebaja es la acordada con el alumno y vive en `cita_estudiante`; lo que pasa del límite (`agenda_regla.rebaja_maxima_porcentaje`) queda en `por_autorizar` y la declaración no se confirma hasta que administración lo aprueba (descuento) o lo rechaza (deuda). No cambia el pago al tutor.
- El QR que no coincide se observa; nunca se confirma por otro importe.
- Los minutos se reservan al cerrar y se consumen al confirmar. Vale la fecha de la clase y se usa primero el paquete que vence antes.
- Todo se fecha el día en que la clase empezó de verdad; en una falta o cancelación, el programado.
- Al tutor se le paga por segundos reales; solo se redondea el importe. La tarifa es la congelada en la cita.
- Quien declaró no confirma, y nadie liquida lo suyo. Tampoco anula su propio pago o recibo, ni devuelve su propia clase, aunque lo pida desde el libro diario.
- Devolver una clase toma el bloqueo de su tutor, igual que preparar su liquidación: gana una de las dos.
- Una liquidación se paga entera. Si una parte ya se pagó con un asiento manual, primero se anula ese asiento.
- Una cuenta con movimientos no cambia de titular (079).
- Nada se edita. `ReversionService` se engancha a la anulación de asientos: anular desde el libro o desde aquí hace lo mismo.
- Un mes no se cierra con declaraciones observadas; con declaraciones por confirmar, solo dejando un motivo (077). Después se asientan con otra `fecha_contable` y ya no se pueden observar.
- La declaración no crea `transaccion_venta`, así que aquí no se usa `cpa.agenda_motor`.

## Orden de bloqueos

Turno de la agenda (`fn_agenda_turno`), declaración o documento, alumnos (3702) en orden, tutor (3703), periodo (3701) y al final el correlativo del asiento.

## Cuadre

`v_cuadre_auxiliares` compara cada auxiliar con su cuenta y `v_incidencias_cobros` busca documentos que no coinciden con su asiento. Las dos deben salir vacías de diferencias; `test/etapa4/propiedades.spec.ts` lo comprueba tras cientos de operaciones al azar. `SIN_TITULAR` es un saldo anterior que no está a nombre de nadie: se informa y no descuadra.

## Por confirmar con el contador

Las cuentas con `por_confirmar` en `configuracion_cuenta_operativa` y la vigencia de los paquetes (`agenda_regla.vigencia_paquete_dias`). No se calcula ningún impuesto.
