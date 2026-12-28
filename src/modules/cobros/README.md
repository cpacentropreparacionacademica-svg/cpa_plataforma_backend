# Cobros

De lo que el tutor declara al cerrar una clase hasta el asiento, la deuda, el paquete y el pago al tutor. Rutas en Swagger (`/api/contabilidad/declaraciones`, `paquetes`, `pagos-qr`, `deudas`, `rendicion`, `recibos`, `liquidaciones`, `cobranza`, `cuadre`, `por-revisar`, `cobros`, `rebajas`, `castigos`; y en `/api/caja`: `cobrar`, `cobros`, `rebajas`).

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
| `cobro_caja`, `_renglon`, `_evento`       | Lo cobrado en ventanilla (`CB-`), sus renglones por versión y su historial                                             |
| `rebaja_deuda`                            | Rebaja de una deuda que ya existe (`RB-`), dentro de un cobro o sola                                                   |
| `gestion_cobranza`                        | Lo que se habló con cada alumno que debe. Solo se agrega                                                               |
| `castigo_deuda`, `castigo_deuda_detalle`  | Deuda que se da por perdida (`CD-`) y qué partidas abarca                                                              |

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

## El cobro de ventanilla

Un solo pago (efectivo, QR, saldo a favor) por varias cosas: deudas, clases por venir, anticipos, paquetes, productos, cargos y deudas castigadas. `caja/cobro-caja.service.ts` lo registra y `caja/revision-cobros.service.ts` le da el check.

- **Se cobra ya y se revisa después.** Al cobrar, el dinero entra a la caja de quien cobró y lo cobrado queda apartado: la partida (`fn_apartado_partida`), el saldo a favor (`fn_saldo_a_favor`) y las existencias (`inventario.fn_apartado`). Nada entra al mayor hasta el check.
- **Todo lector de deuda resta lo apartado** y lo muestra como `por_revisar`. La base lo repite (`fn_respetar_apartado`): un asiento de otro camino no puede gastar lo que un cobro apartó. Un asiento manual contra la cuenta del alumno cancela solo lo libre; el resto queda a su favor.
- El check hace **un solo asiento** con la fecha del cobro (`dominio/asiento-cobro.ts`, la misma función de la vista previa y del recibo). Si ese mes ya cerró, lleva `fecha_contable`. Confirma también los paquetes, asienta las rebajas dentro del límite y descarga las existencias al costo de ese momento.
- Un paquete, una rebaja o un anticipo de un cobro no se confirman, corrigen ni anulan aparte (`PAQUETE_DE_COBRO`, `REBAJA_DE_COBRO`).
- El anticipo de una clase queda apartado para ella (`v_anticipo_de_clase`) y se propone al cerrarla. Si la clase se cancela, vuelve a su saldo a favor. Un cobro con varias clases o con un anticipo aparte es un solo dinero: lo de las otras clases se resta una vez por asiento.
- El efectivo que se devuelve sale de una caja abierta (`caja`) o de ninguna, con su motivo (`fuera_de_caja`): `paquetes/salida-de-caja.ts`. Al devolver saldo siempre se dice. Al anular solo si el cobro es de otro día y lo anula otra persona: la caja de quien cobró ya se contó, y puede que ya no trabaje aquí. Si falta, 422 `ELIGE_LA_CAJA` con las que hay. Lo pagado por QR no sale de ningún cajón. No alcanza a las ventas de tienda anteriores al cobro único ni a lo que vuelve al anular una devolución: siguen en su caja original.
- Un paquete no vence mientras falte cerrar una clase dada dentro de su plazo: 409 `CLASE_SIN_CERRAR`, que dice cuál.
- Devolver lo que queda de un paquete usado (`horas-a-favor/`, `HF-`): se pide con motivo, otra persona da el check y las horas libres pasan, por lo que costaron, a saldo a favor. Si el paquete se debe, ese valor baja primero la deuda. Si las horas cambiaron antes del check, 409 `HORAS_CAMBIARON`. En el kardex es un `VENCIMIENTO` con ese documento, y se lee como `A_FAVOR`.
- Si la clase o el alumno vuelven (deshacer, series, volver a poner, reprogramar, devolver una clase confirmada), la base reengancha solo lo que siga libre de su propio cobro y anota el resto en `anticipo_gastado`: vuelve a figurar por pagar. Lo de otro cobro queda como saldo libre, porque ese cobro se puede anular. No impide deshacer. Lo hacen los triggers `trg_vuelve_*` de `cita` y `cita_estudiante`, con el turno del alumno.
- Si llegó menos efectivo se observa. Si llegó más, se explica y es sobrante.
- Un QR que no llegó al banco (`en_banco: false`) no recibe el check: 409 `QR_NO_ESTA_EN_EL_BANCO`, y se observa. Es `false` solo cuando el extracto vigente cubre, sin huecos aunque sean varios seguidos, desde el día del pago hasta el último en que el banco pudo asentarlo: los `dias_ventana` de la cuenta, y al menos un día hábil (`esperaDelBanco`, con el calendario de la conciliación). Antes es `null` y no frena; si aparece, `true` siempre. `exigirEnBanco` lo exige en toda ruta que lleva un QR a los libros: cobros, clases (solas o varias), matrículas, paquetes y cobros directos. Si el pago se reparte entre varios días, se espera desde cada uno.
- **Un paquete da derecho a horas, no es dinero.** Su venta va a la cuenta de paquetes del alumno, nunca a su saldo a favor, y el ingreso nace al consumirlas. `paquetes/cobertura.ts` reparte las horas libres entre todas sus clases pendientes, con las reglas de `reservas.service.ts`: una clase cubierta no se paga por adelantado (409 `CUBIERTA_POR_PAQUETE`) y una cubierta en parte, solo por lo que falta (`por_pagar`). Vale también si el paquete va en el mismo cobro, y mientras se observa: nadie usa esas horas, pero la clase tampoco se cobra otra vez. Los minutos van enteros: si hacen falta para el resto, valen el resto (`cuadrarAlumno`), así lo prometido en caja siempre se puede cerrar.
- **Lo que quedó debiendo y nadie confirmó también se cobra.** La ficha lo trae en `por_confirmar` (clase, falta, cancelación tardía o matrícula) y el renglón es `POR_CONFIRMAR` con su `id_declaracion`. Entra como anticipo de esa clase o matrícula; al confirmarla, `pagado-en-caja.ts` lo pasa de «debe» a saldo a favor en otra versión, así que no queda deuda y saldo a la vez. Si se confirma por menos, el resto queda libre; por más, la diferencia es deuda. Antes hace falta el check del cobro (409 `COBRO_POR_REVISAR`). La bandeja lo muestra en `alumnos[].pagado_en_caja`, y el asiento propuesto ya lo cuenta.
- `cobrado_por_revisar` trae lo ya cobrado sin check que no se ve en ninguna de sus clases (un anticipo suelto, o el de una clase cancelada o de la que salió), para no cobrarlo dos veces.
- Quien se dio de baja (`activo: false`) sigue en caja mientras deba algo, tenga saldo o un cobro por revisar: se le cobra lo que debe y 422 `ALUMNO_DE_BAJA` si se le quiere vender o recibir algo más.
- El comprobante de un QR tiene una sola llave (`conciliacion/texto.ts`): mayúsculas, letras y números, sin ceros a la izquierda. Es la misma al cobrar y al buscarlo en el banco. Solo ceros no identifica un pago: 400.
- Con `total_visto`, un cobro cuyo total cambió no se registra (409 `TOTAL_CAMBIO`). No se da vuelto mientras algo queda debiendo.
- Corregir guarda otra versión; no cambia alumno, fecha ni tienda. Solo corrige quien cobró, y nadie que lo registró o corrigió puede revisarlo.
- Anular antes del check suelta todo. Después, revierte el asiento y con él la deuda, el saldo, el paquete, las existencias, el QR y la caja; hace falta `TRANSACCION.REVERT`. No se puede si el paquete ya se usó o el anticipo ya se gastó.
- **Nadie quita el dinero que una clase ya declaró.** Anular o corregir un cobro, y anular un recibo o devolver una clase que dejó dinero a favor, también desde el libro, responde 409 `SALDO_YA_DECLARADO` con las clases si las deja sin respaldo (`deudas/saldo-respaldado.ts`). La salida: observarlas, que se corrijan a «debe» y entonces anular; a quien no puede observar se le pide que avise a contabilidad. Un asiento hecho a mano sí se revierte: el aviso llega al confirmar la clase. Lo que ya faltaba antes no impide nada. El anticipo de una clase nunca paga otra.
- Con el check dado, no lo deshace quien cobró, pidió la rebaja o propuso el castigo: 409 `SEPARACION_DE_FUNCIONES`, también desde el libro.
- Quien cobra no lee motivos de contabilidad: de un castigo solo ve su número, y de una reversión nunca su glosa (`CONCEPTO_EN_CAJA`).
- Resolver la rebaja de un cobro sube su `version_fila`: el check anterior ya no vale, porque su asiento cambió.
- Un producto guarda su `precio_lista` del momento: la revisión ve si se vendió a otro.

## Quedar debiendo

- `debe` vale para paquetes, productos y cargos, siempre con alumno. Cada renglón es su propia deuda; si solo se debe una parte, primero lo anterior, después otros cargos, paquetes y productos (`repartirDebe`). Un paquete que se queda debiendo da las mismas horas.
- **Cargo** (`caja/cargo.ts`, `CAJA.CARGO.CREAR`): `OTRO` va a `INGRESO_OTROS_COBROS`. `ANTERIOR`, lo que ya debía antes del sistema, no es ingreso: sale de `SALDO_ANTERIOR_CXC`, por defecto la cuenta general de clientes, y el total por cobrar no cambia. Las dos cuentas nacen con `por_confirmar`.
- Los días se cuentan desde `fecha_origen`; el asiento lleva la fecha del cobro y un mes cerrado no se toca. `fecha` es desde cuándo se debe y `fecha_contable`, la de los libros: un pago no puede ser anterior a esta.
- Puede no entrar dinero (`solo_deuda`). Hasta el check la deuda está en `v_deuda_por_revisar`: se ve en `debe_por_revisar`, fuera del saldo y de los tramos, y no se cobra ni se castiga. Vale también para un paquete vendido aparte que espera confirmación (sin `id_cobro`).
- El check se rechaza entero si su asiento no lleva justo lo que el cobro dejó debiendo (`fn_cobro_deja_su_deuda`, 409 `DEUDA_SIN_ASENTAR`): un servidor anterior no conoce los cargos y perdería esa deuda.
- `v_deuda_de_cobro` une cada partida con su renglón. Si no dicen lo mismo, `v_incidencias_cobros` lo muestra (`COBRO_Y_SU_DEUDA`).

## Cobranza

- `GET contabilidad/deudas` trae `libros`: lo que deben todos los alumnos contra el mayor (`por_cobrar + por_revisar - a_favor_en_cuenta = de_alumnos`) y, aparte, `sin_alumno`: lo que la cuenta general tiene sin titular. Se reparte con cargos `ANTERIOR`; negativo es que se repartió de más. Con un tramo elegido, `totales` es de los alumnos de ese tramo y `totales_sin_tramo`, de todos.
- `POST` y `GET contabilidad/deudas/:id/gestiones` (`CONTABILIDAD.COBRANZA.GESTIONAR`). Vale la última promesa de cada alumno (`v_promesa_de_pago`). La cumplen los pagos de su deuda posteriores, con check o sin él: un anticipo, una compra, una rebaja o un castigo no. Desde el día siguiente está `VENCIDA`.
- `llamar` (`cobranza/gestiones.sql.ts`): tiene una promesa por atender, llegó `volver_el`, o debe hace más de 30 días sin gestión en los últimos 7. La promesa se atiende desde las 16:00 del día en que vence, con la misma condición que su aviso (`PROMESA_POR_ATENDER`): vale también para lo que espera el check, y una llamada anterior a esa hora no la quita. Al que ya se llamó después, no hasta mañana.
- `deudas/exportar`: una fila por documento de los alumnos elegidos, con todas sus deudas aunque se filtre por tramo; `pagado` es solo lo que pagó, aparte de `rebajado` y `dado_por_perdido` (en las consultas, `pagado` los incluye). Lo que espera el check va en `por_revisar`, nunca en `saldo`: cada columna suma lo mismo que la pantalla. El resumen suma esas filas y después compara a todos con el mayor. Todo sale de una sola foto de la base.
- `deudas/:id/estado-de-cuenta?desde&hasta`: `saldo_anterior + cargos - abonos = saldo_final`, con lo que tiene a favor restado. Es la hoja de la familia: cada `concepto` se escribe desde el documento (`cobranza/en-palabras.ts`), nunca desde la glosa, que puede llevar motivos internos. `debe` y `pendientes` son los de hoy.

## Rebaja y castigo

- El límite de una rebaja (`agenda_regla.rebaja_maxima_porcentaje`) se mide sobre el importe original del documento y suma las anteriores (`caja/limite-de-rebaja.ts`). Por encima queda `POR_AUTORIZAR` y no baja la deuda hasta que otra persona la aprueba. Va contra Descuentos.
- Un castigo lo propone contabilidad y lo aprueba dirección, nunca la misma persona. Propuesto, la deuda sigue igual. Aprobado, va contra `INCOBRABLES`; lo que se cobre después entra en `RECUPERACION_INCOBRABLES`. Las dos cuentas nacen con `por_confirmar`. Con cobros posteriores no se anula (`CASTIGO_CON_COBROS`).

## La bandeja única

`GET contabilidad/por-revisar` junta cobros, clases, matrículas, paquetes, rebajas, castigos y cierres de caja (`por-revisar/`). Con `estado=REVISADO`, lo que ya tiene el check, quién lo dio y cuándo; con `estado=ANULADO`, lo anulado, retirado, rechazado o reabierto, con `anulado: {por, en, motivo}`. `POST …/check` revisa hasta 100: cada documento en su propia transacción, por su mismo servicio y con su propio permiso. Un cierre de caja que no cuadra se revisa solo (`CIERRE_CON_DIFERENCIA`).

## Las horas de curso en el pago al tutor

Una sesión entra en la liquidación si se dictó: coordinación la marcó `Dictada`, o ya terminó y tiene al menos un alumno presente. Se paga por sus horas programadas, o las reales si se anotaron, con la tarifa del tutor en esa fecha (`liquidaciones/cursos-en-liquidacion.ts`). `vigente` impide pagarla dos veces, igual que a una clase.

Lo que vale su hora queda fijo en `clase_curso_pago` al anotar la asistencia o marcarla dictada: cambiar después el pago del tutor no recalcula lo que ya dio. Si la clase pasa a otro tutor o a otra fecha, vale lo de ese tutor ese día.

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
- Al tutor se le paga el tiempo programado de cada clase del calendario, en `segundos`; la que se anotó sin calendario, por su tiempo real. Solo se redondea el importe. La tarifa es la congelada en la cita.
- Quien declaró no confirma, y nadie liquida lo suyo; aprobar y pagar la de otro sí puede hacerlo la misma persona. Tampoco anula su propio pago o recibo, ni devuelve su propia clase, aunque lo pida desde el libro diario.
- Quien trabaja en el centro y también es alumno no cobra, confirma, anula, prorroga ni rebaja lo suyo (`exigirNoSerAlumno`).
- La clave de idempotencia reconoce el reintento de un envío; `exigirSinRepetir`, dos envíos del mismo documento con claves distintas. Un paquete, un cobro o una devolución igual a uno vigente de hace menos de 5 minutos responde 409 `YA_EXISTE` con `field: es_otra`; si de verdad es otro, se reenvía con `es_otra: true`.
- El historial de una liquidación sale de sus asientos: cada pago y cada anulación, aunque se repitan.
- Devolver una clase toma el bloqueo de su tutor, igual que preparar su liquidación: gana una de las dos.
- Una liquidación se paga entera, y con descuento de faltantes no lleva una fecha anterior al faltante que cubre. Si una parte ya se pagó con un asiento manual, primero se anula ese asiento.
- Una cuenta con movimientos no cambia de titular (079).
- Nada se edita. `ReversionService` se engancha a la anulación de asientos: anular desde el libro o desde aquí hace lo mismo.
- Un mes no se cierra con declaraciones o cobros observados; con declaraciones, paquetes, cobros o rebajas por revisar, solo dejando un motivo (077). Después se asientan con otra `fecha_contable` y ya no se pueden observar.
- La declaración no crea `transaccion_venta`, así que aquí no se usa `cpa.agenda_motor`.

## Orden de bloqueos

Turno de la agenda (`fn_agenda_turno`), declaración o documento, alumnos (3702) en orden, tutor (3703), pagos por QR en orden, periodo (3701) y al final el correlativo del asiento. Anular cualquier documento también empieza por el turno.

Un cobro de ventanilla: turno (si paga una clase, y siempre al revisar o anular), cobro, alumno, productos por id, periodo, correlativo y pago por QR. El periodo va después de los productos: antes, un cierre de mes a la vez podía trabarse con él.

## Cuadre

`v_cuadre_auxiliares` compara cada auxiliar con su cuenta y `v_incidencias_cobros` busca documentos que no coinciden con su asiento. Incluyen cobros de ventanilla, rebajas y castigos. Las dos deben salir vacías de diferencias; `test/etapa4/propiedades.spec.ts` lo comprueba tras cientos de operaciones al azar, y `propiedades-simultaneas.spec.ts` con varias personas a la vez y deshaciéndolo todo; `test/cobro-unico/simultaneas.spec.ts`, `carreras.spec.ts` y `azar.spec.ts` hacen lo mismo con la ventanilla. `SIN_TITULAR` es un saldo anterior que no está a nombre de nadie: se informa y no descuadra.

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

## Cuando quien cobró ya no está

- Su cobro observado lo corrige contabilidad, con motivo, y el check lo da una tercera persona.
- Al corregir cuánto se cobró no sale dinero (`corregirEnCaja`): el cambio entra hoy en la caja de quien cobró, lo corrija quien lo corrija. Si ya no tiene caja, la diferencia queda sin caja y su último cierre no cambia.

## Un cobro de un mes que ya cerró

- Un cobro de caja o una matrícula se corrige igual y se asienta con fecha de un mes abierto.
- Una clase no: el tutor no puede corregir la de un mes cerrado. Por eso no se observa, no se devuelve y no se revierte su asiento; si hace falta, dirección reabre el mes.

## Lo pagado por QR al anular

Con `qr_a_favor: true`, la parte por QR no se suelta: queda como anticipo del alumno en un cobro nuevo con el mismo comprobante, por revisar y sin caja (`pagos-qr/qr-a-favor.ts`). El banco no cambia. Desde ahí se usa, o se devuelve en efectivo y sale de una caja. Vale para un cobro, un paquete, un recibo y una matrícula. Hace falta un alumno.

- Ese cobro dice de dónde viene (`viene_de`) y es solo ese QR: no se corrige a efectivo (422 `SOLO_QR`, y la base tampoco lo admite), porque no entraría a ninguna caja.
- Su check lo da alguien que no haya registrado, corregido ni anulado ese pago antes, aunque se anule varias veces seguidas.
- La llave de un QR la escribe la base, así que con ceros o sin ellos es el mismo pago para cualquier versión del servidor.

## Horas de un paquete que pasan a favor

Lo que costaron las horas libres se reparte en tres (`horas-a-favor/respaldo.ts`): baja primero lo que todavía debe por el paquete (`a_deuda`), lo rebajado o castigado no se devuelve (`perdonado`, contra la cuenta de paquetes vencidos) y solo lo que pagó queda a favor (`a_favor`).

- Es dinero lo que entró con un cobro o un recibo, con check. Un ajuste a mano que bajó esa deuda cuenta como perdonado.
- Con un cobro, una rebaja o un castigo de esa deuda sin resolver no se pide ni se aprueba: 409 `DEUDA_SIN_RESOLVER`. Si todo se perdonó: 409 `HORAS_SIN_PAGAR`. Se calcula otra vez al dar el check.
- Mientras sigan a favor, lo que las respalda no se deshace por ninguna ruta: 409 `HORAS_YA_A_FAVOR`. Primero se revierte el documento `HF-`.
- Antes de pedirlo, el paquete y cada `paquetes_vigentes[]` al cobrar traen ese reparto en `previsto`, o null si no se puede pasar. Solo informa: se vuelve a mirar al pedir y al dar el check.
- Un castigo propuesto solo lo ve quien da el check. A los demás se les dice `{ tipo: 'CONTABILIDAD', id: null, numero: null }`.
- Lo castigado de unas horas que ya entregó no se le vuelve a cobrar.

## Reglas menores de caja

- No se castiga a quien tiene dinero a su favor o lo dejó y espera el check: 409 `TIENE_SALDO_A_FAVOR`.
- El precio escrito en cero se rechaza. En caja se cobra con la fecha de hoy; con otra, solo contabilidad.
- Con una rebaja sin autorizar, Cobrar pide lo mismo que ve el tutor. Si se rechaza, la diferencia queda como deuda.
