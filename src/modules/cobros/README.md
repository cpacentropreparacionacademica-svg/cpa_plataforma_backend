# Cobros

De lo que el tutor declara al cerrar una clase hasta el asiento, la deuda, el paquete y el pago al tutor. Rutas en Swagger (`/api/contabilidad/declaraciones`, `paquetes`, `pagos-qr`, `deudas`, `rendicion`, `recibos`, `liquidaciones`, `cobranza`, `cuadre`).

## Quién guarda qué

| Tabla                                     | Verdad que guarda                                                                                                      |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `transaccion` y sus movimientos           | El dinero. Todo saldo sale de aquí                                                                                     |
| `asiento_numero`                          | Número correlativo de cada asiento (`AS-2027-0001`). Lo pone la base                                                   |
| `partida_abierta`                         | Qué se debe de cada documento: alumnos, tutores y honorarios. La derivan triggers de los movimientos; nadie la escribe |
| `declaracion_cobro`, `_alumno`, `_evento` | Lo declarado, por versión, y su historial. Las versiones anteriores no se tocan                                        |
| `paquete_alumno`, `paquete_movimiento`    | Horas compradas, en qué va su venta y su kardex en minutos y en bolivianos                                             |
| `caja_paquete`                            | Lo que un paquete dejó o sacó de la caja de quien lo vendió                                                            |
| `prepago_sin_horas`                       | Prepago anterior que no compró horas                                                                                   |
| `recibo_cobro`                            | Cobro de una deuda o entrega de un faltante                                                                            |
| `devolucion_saldo`                        | Efectivo entregado a un alumno de su saldo a favor                                                                     |
| `pago_tutor`, `pago_tutor_detalle`        | Liquidación y sus clases. `vigente` impide pagar una clase dos veces                                                   |
| `pago_qr`, `pago_qr_parte`                | Cada pago por QR, de cuánto fue y qué parte usa cada documento                                                         |

## El asiento de una clase

`dominio/asiento-declaracion.ts` arma las líneas. La vista previa y la confirmación usan la misma función.

| Debe                                             | Haber                                                      |
| ------------------------------------------------ | ---------------------------------------------------------- |
| Caja: efectivo **recibido**                      | Ingreso por clases                                         |
| Banco: QR                                        | Sobrante de caja, si llegó de más                          |
| Paquetes del alumno: costo de sus horas          |                                                            |
| Por cobrar al alumno: lo que debe                |                                                            |
| Por cobrar al tutor: efectivo faltante           |                                                            |
| Descuentos                                       |                                                            |
| Saldo a favor del alumno (2.1.07): lo que se usó | Saldo a favor del alumno: lo que pagó de más y se confirmó |

Con paquete, el ingreso es lo que costaron esas horas, no la tarifa del día: así el prepago llega a cero cuando se acaban los minutos.

## El asiento de una matrícula

Matricular en un curso crea una declaración de origen `MATRICULA` (`matriculas/cobro-matricula.service.ts`), sin cita ni tutor. Usa la misma función del asiento: ingreso por cursos por el precio de lista, con la fecha de la matrícula, contra caja, banco, saldo a favor, descuentos y lo que quede debiendo.

- El dinero lo confirma contabilidad, nunca quien matriculó. Si el efectivo no coincide se observa: no hay tutor a quien cobrarle la diferencia.
- La rebaja vive en `inscripcion_curso`, con el mismo límite y la misma autorización que la de una clase. Rechazada, el exceso queda como deuda.
- **Anular** deshace el cobro (asiento contrario y dinero por devolver) y libera el lugar; no se puede si el alumno ya asistió o si su deuda ya se cobró en parte. **Dar de baja** libera el lugar y conserva el cobro y la deuda.
- Las matrículas anteriores a la migración 100 no se cobran solas. Se registra su cobro con fecha de hoy, o se deja dicho por qué no corresponde (`DESCUENTO.AUTORIZAR`).

## Las horas de curso en el pago al tutor

Una sesión entra en la liquidación si se dictó: coordinación la marcó `Dictada`, o ya terminó y tiene al menos un alumno presente. Se paga por sus horas programadas, o las reales si se anotaron, con la tarifa del tutor en esa fecha (`liquidaciones/cursos-en-liquidacion.ts`). `vigente` impide pagarla dos veces, igual que a una clase.

Antes esas horas se sumaban como ajuste a mano. Si hay ajustes en las mismas fechas, preparar responde `409 AJUSTES_EN_EL_PERIODO` hasta que se envía `confirma_ajustes: true`; una sesión ya pagada así se marca con `liquidaciones/cursos-pagados`.

## Reglas

- Cobrar de menos es deuda. La rebaja es la acordada con el alumno y vive en `cita_estudiante`; lo que pasa del límite (`agenda_regla.rebaja_maxima_porcentaje`) queda en `por_autorizar` y la declaración no se confirma hasta que otra persona de administración lo aprueba (descuento) o lo rechaza (deuda). Quien la acordó no decide, tampoco administración. No cambia el pago al tutor.
- El QR que no coincide se observa; nunca se confirma por otro importe. Mientras tanto no hay asiento que mostrar (`qr_no_coincide`).
- Confirmar con más o menos efectivo del declarado exige `motivo_diferencia`; también lo exige la base.
- Una declaración confirmada muestra el asiento que quedó en los libros (`declaraciones/asiento-real.ts`), no uno recalculado.
- Un paquete se vende sin asiento y queda por confirmar. Sus horas ya se reservan, pero la clase no se confirma antes que él. Quien lo vendió o corrigió no lo confirma. Observado, no admite más reservas.
- Lo que cobra un cajero entra a su caja al vender. Confirmar no la toca; corregir y anular dejan otro movimiento.
- Un pago por QR se reparte entre clases, paquetes y recibos sin pasar de su total (`pagos-qr/reparto-qr.ts`; la base lo repite). Sin total escrito, el pago es lo declarado. Lo escrito solo lo corrige contabilidad.
- Si un pago por QR no alcanza, con qué documentos se comparte y por cuánto lo ve solo quien tiene `CONTABILIDAD.DECLARACION.READ`; a los demás se les dice cuánto queda (`error.disponible`). Un comprobante sin letras ni números se rechaza (`referenciaDeQr`).
- Pagar de más se admite solo con `queda_a_favor` igual a la diferencia (`exigirQuedaAFavor`). Nace con el asiento, en la cuenta de pasivo del alumno: no es ingreso.
- El saldo a favor es ese pasivo más lo que un asiento manual haya dejado de más en su cuenta por cobrar (partidas negativas); `fn_partidas_a_favor` los junta. Nunca se usa solo: se elige, queda apartado al declararlo y se gasta al confirmar. No sirve para una clase anterior a ese dinero. Quien puede anular un cobro puede devolverlo en efectivo.
- Los minutos se reservan al cerrar, con su costo ya fijado, y se consumen al confirmar. Vale la fecha de la clase y se usa primero el paquete que vence antes.
- Una clase cerrada tiene su declaración o no se cierra (`trg_exigir_declaracion`). Las que se cerraron antes de activar los cobros quedan observadas y en «por regularizar», con lo que se había enviado, hasta que se reenvían (`v_clase_sin_declarar`). Si su mes ya estaba cerrado se reenvían igual y se asientan con otra fecha contable.
- Todo se fecha el día en que la clase empezó de verdad; en una falta o cancelación, el programado.
- Al tutor se le paga por segundos reales; solo se redondea el importe. La tarifa es la congelada en la cita.
- Quien declaró no confirma, y nadie liquida lo suyo; aprobar y pagar la de otro sí puede hacerlo la misma persona. Tampoco anula su propio pago o recibo, ni devuelve su propia clase, aunque lo pida desde el libro diario.
- Quien trabaja en el centro y también es alumno no cobra, confirma, anula, prorroga ni rebaja lo suyo (`exigirNoSerAlumno`).
- La clave de idempotencia reconoce el reintento de un envío; `exigirSinRepetir`, dos envíos del mismo documento con claves distintas. Un paquete, un cobro o una devolución igual a uno vigente de hace menos de 5 minutos responde 409 `YA_EXISTE` con `field: es_otra`; si de verdad es otro, se reenvía con `es_otra: true`.
- El historial de una liquidación sale de sus asientos: cada pago y cada anulación, aunque se repitan.
- Devolver una clase toma el bloqueo de su tutor, igual que preparar su liquidación: gana una de las dos.
- Una liquidación se paga entera, y con descuento de faltantes no lleva una fecha anterior al faltante que cubre. Si una parte ya se pagó con un asiento manual, primero se anula ese asiento.
- Una cuenta con movimientos no cambia de titular (079).
- Nada se edita. `ReversionService` se engancha a la anulación de asientos: anular desde el libro o desde aquí hace lo mismo.
- Un mes no se cierra con declaraciones observadas; con declaraciones o paquetes por confirmar, solo dejando un motivo (077). Después se asientan con otra `fecha_contable` y ya no se pueden observar.
- La declaración no crea `transaccion_venta`, así que aquí no se usa `cpa.agenda_motor`.

## Orden de bloqueos

Turno de la agenda (`fn_agenda_turno`), declaración o documento, alumnos (3702) en orden, tutor (3703), pagos por QR en orden, periodo (3701) y al final el correlativo del asiento. Anular cualquier documento también empieza por el turno.

## Cuadre

`v_cuadre_auxiliares` compara cada auxiliar con su cuenta y `v_incidencias_cobros` busca documentos que no coinciden con su asiento. Las dos deben salir vacías de diferencias; `test/etapa4/propiedades.spec.ts` lo comprueba tras cientos de operaciones al azar, y `propiedades-simultaneas.spec.ts` con varias personas a la vez y deshaciéndolo todo. `SIN_TITULAR` es un saldo anterior que no está a nombre de nadie: se informa y no descuadra.

## Lo que espera al contador en una gestión

Para la lista de control del cierre de gestión: `$1` primer día, `$2` último día. Cuenta declaraciones y paquetes por confirmar u observados, y las clases cerradas antes de activar los cobros que nadie reenvió. `test/etapa4/devolver-saldo.spec.ts` ejecuta este mismo texto.

<!-- control -->

```sql
SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(x.importe), 0)::numeric(14,2) AS importe,
       (ARRAY_AGG(x.numero ORDER BY x.fecha, x.numero))[1:5] AS ejemplos
  FROM (SELECT d.numero, d.fecha,
               (SELECT COALESCE(SUM(a.efectivo + a.qr), 0) FROM contabilidad.declaracion_alumno a
                 WHERE a.id_declaracion = d.id_declaracion AND a.version = d.version) AS importe
          FROM contabilidad.declaracion_cobro d
         WHERE d.estado IN ('POR_CONFIRMAR', 'OBSERVADA') AND d.fecha BETWEEN $1::date AND $2::date
        UNION ALL
        SELECT p.numero, p.fecha_venta, p.efectivo + p.qr
          FROM contabilidad.paquete_alumno p
         WHERE p.estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND p.id_cobro IS NULL AND p.fecha_venta BETWEEN $1::date AND $2::date
        UNION ALL
        SELECT c.numero, c.fecha, c.efectivo + c.qr
          FROM contabilidad.cobro_caja c
         WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO') AND c.fecha BETWEEN $1::date AND $2::date
        UNION ALL
        SELECT v.numero, v.fecha, 0 FROM contabilidad.v_clase_sin_declarar v WHERE v.fecha BETWEEN $1::date AND $2::date) x
```

## Por confirmar con el contador

Las cuentas con `por_confirmar` en `configuracion_cuenta_operativa` y la vigencia de los paquetes (`agenda_regla.vigencia_paquete_dias`). No se calcula ningún impuesto.
