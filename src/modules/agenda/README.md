# Agenda

Citas de uno o varios alumnos, series, choques, dictado y calendario por rango. Contrato de la API en Swagger (`/api/tutor/*` y `/api/agenda/*`, mismas formas).

## Quién guarda qué

| Tabla              | Verdad que guarda                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `cita`             | Cuándo, dónde, con quién y en qué estado. `version_registro` sube con cualquier cambio                                          |
| `cita_estudiante`  | Precio congelado, rebaja, asistencia y cargo de cada alumno                                                                     |
| `clase_por_hora`   | La clase **dictada**: horas reales. Nace al iniciar, una sola por cita, y de ahí se paga al tutor. No repite precios ni alumnos |
| `agenda_ocupacion` | Quién está ocupado. La derivan triggers de `cita`, `cita_estudiante` y `clase_curso`; `ex_agenda_ocupacion` impide el choque    |
| `cita_evento`      | Historial. Solo se agrega                                                                                                       |
| `cita_operacion`   | Antes y después de cada operación, para deshacerla                                                                              |
| `cita_cierre`      | Hora en que se abrió el cierre, borrador y lo declarado al enviar                                                               |

## Cómo escribe

Todo pasa por `MotorAgendaService.ejecutar`: una transacción con idempotencia que primero toma el turno de la agenda (`fn_agenda_turno`) y después lee. Así lo comprobado sigue siendo cierto al guardar y dos series que se cruzan esperan en vez de interbloquearse. Dentro del trabajo se usa siempre `turno.manager`: pedir otra conexión agota el grupo cuando hay muchas personas a la vez.

La hora es `fn_agenda_ahora()`: la del servidor, en La Paz. Las pruebas la reemplazan para fijar el reloj.

`UnionCobro` y `EstadoCitaService` son lo único que otro módulo debe usar. El reloj (`modules/avisos`) usa además `DictadoService.iniciarSola`.

## La unión con los cobros

`AgendaModule` usa `DeclaracionesService` (`modules/cobros`) como `UnionCobro`: el cierre y lo que se cobró se guardan en la misma transacción. Si la declaración no cuadra, la clase sigue en curso.

- `registrar` llega con `origen`: `CLASE` al cerrar, corregir o registrar dictada; `FALTA` cuando nadie vino; `CANCELACION_TARDIA` al cancelar fuera de plazo.
- `retirar` se llama al deshacer una cancelación.
- Confirmar, observar y devolver mueven la cita con `EstadoCitaService`, dentro de la transacción del asiento. Una cita `CANCELADA` no cambia de estado: se confirma su declaración.

## Inicio automático

A su hora, el reloj inicia la cita con la hora programada, `iniciada_sola` y sin autor. Si el tutor salió después de su clase anterior, empieza a esa salida: no cobra dos veces el mismo rato. No la inicia si el tutor tiene otra abierta o el mes está cerrado. `NADIE_VINO` vale también para la que inició sola, con el mismo cargo.

Una clase en curso la puede cancelar, editar, reprogramar o marcar «nadie vino» coordinación (`InicioAutomaticoService`), la iniciara el reloj o una persona, y aunque el tutor ya tuviera el cierre abierto: se enfermó a media clase, cambian de aula, llega otro alumno. La clase abierta queda anulada, sin pago, los cierres sin enviar se descartan y la cita vuelve a programada con su número. Desde ahí valen las reglas de siempre y, si su hora sigue vigente, el reloj la reanuda. Con el mismo tutor y a la misma hora programada sigue contando desde que se había iniciado (`cita.inicio_quitado`): el cambio no borra desde cuándo la daba. Editarla no puede dejarla en una hora que ya pasó (`HORA_YA_PASO`): nadie la iniciaría y el tutor que sí la dio no podría cerrarla. El tutor no puede.

## Hora de fin

La hora real de fin queda como constancia: al tutor se le paga el tiempo programado, se cierre cuando se cierre. Vale la primera vez que alguien tocó terminar (`cita_cierre.hora_fin`); abrir el cierre otra vez no la cambia. Otra hora exige una corrección con motivo, que queda en `cita.fin_anotado`, en `correccion_fin` y en el historial (`HoraFinService`).

Si al tocar terminar ya debía haber empezado otra clase del mismo tutor, esta se olvidó cerrar: se propone su fin programado (`propone_fin_programado`). Con la hora de ese momento, la siguiente no se podía registrar. En los demás casos vale la hora en que se tocó terminar. Una clase observada también corrige su hora de fin, con motivo, sin pisar otra clase dada.

## Precio y pago por hora

- Alumno: `fn_tarifa_clase`. Tutor: `fn_pago_hora_tutor`, que da su pago propio o, si está vacío, el general (`pago_tutor_general`) de la fecha de la clase. Cero es cero a propósito.
- La cita guarda los dos valores al crearse. Solo se recalcula el pago si cambian la fecha o el tutor.
- Se puede elegir solo el tema: cada uno tiene su fila con subtema `General`. La 112 se la dio a los que había; la 111 se la da a los que se crean, se reactivan o cambian de nombre.
  - Al renombrar un tema o una materia, la fila general cambia con ellos y conserva su `id_tree`, también de a una fila.
  - Si el nombre nuevo ya tiene la suya en uso, queda esa y la anterior pasa a baja con sus clases, que se siguen pudiendo editar; sus tarifas activas pasan a la que queda.
  - Una fila general dada de baja no vuelve sola. Si se dio de baja el tema entero y se reactiva un subtema, la general sigue de baja: hay que reactivarla para volver a elegir el tema sin subtema.
- La tarifa es de la materia, no del tema: elegir otro tema ni busca otra tarifa ni vuelve a calcular el precio guardado.
- Los montos son datos con vigencia. El código no tiene ninguno.

## Clases particulares que se repiten

`cita_serie` guarda los días, cada cuántas semanas y hasta cuándo. Se crea con una fecha o con un número de clases (`termina_tras`); `hasta` es siempre el día en que termina, y es lo único que manda una web anterior. Las fechas salen del mismo dominio que las de los cursos (`registros/dominio/sesiones`).

Cambiar varias (`SIGUIENTES`, `TODAS`) es todo o nada: un choque en un solo día no guarda ninguna. `revisar` con el mismo `alcance` dice antes a cuáles llega y cuáles chocan, y `saltar` deja esos días como están, en su serie. Cambiar los alumnos lleva a las demás solo quién entra y quién sale de la tocada, sin reemplazar su lista; si una se quedaría sin nadie, se dice cuál. Las clases ya empezadas o dadas no cambian.

Si cambia el tutor, `AvisosTutorService` avisa en la misma transacción a quien recibe la clase y a quien la deja, también en los cursos, al reprogramar y al deshacer. También si se cancelan o suspenden sus clases, un solo aviso aunque sean varias, y si eso se deshace.

## Cursos que se repiten

La regla (días, cada cuántas semanas, hasta cuándo, qué fechas se saltan) vive en `curso_version` y `horarios`; cada clase es una fila de `clase_curso`. `clase_curso.fecha_regla` guarda el día que le tocaba a una clase movida sola, y `curso_version.rige_desde` desde cuándo vale la repetición: cambiar «esta y las siguientes» empieza una nueva.

Qué clase responde a cada día, y qué días quedaron sin clase, se deduce de las clases que hay (`reparto.ts`). Por eso vale igual lo que se cambia desde la pantalla «Clases», que no sabe de repeticiones. La regla que no se rompe: **reenviar la repetición que da la ficha no crea, cambia ni cancela nada** (`test/etapa8/repeticion-estable.spec.ts`).

- Solo se cambian las clases por venir, programadas, sin asistencia ni pago (`SE_CAMBIA`). Las demás quedan como están, también con «todas».
- Una que ya empezó o pasó sin darse la cancela coordinación, de a una (`SE_CANCELA`): no se paga y deja de pedir asistencia.
- El orden de los candados es: turno de la agenda, curso, clases. Un choque en una sola fecha no guarda ninguna.
- Un curso con clases por dar no se da de baja (`trg_curso_sin_clases_por_dar`): seguirían ocupando al tutor y el aula. Las de uno que ya lo estaba se abren y se cancelan igual.
- `momento` se deduce de la hora. No depende de que alguien, o un proceso, inicie la clase.
- La asistencia se compara con lo que la persona tenía a la vista (`antes`), y la de una clase pagada no cambia entre «con presentes» y «sin presentes» (`trg_exigir_mismos_presentes`).
- `v_curso_por_terminar` da los cursos sin grupo siguiente, desde 7 días antes de su última clase hasta 14 después.

## Clases que nadie cerró

`fn_limite_de_la_clase` dice hasta cuándo puede seguir en curso una clase: su día o, si cruza la medianoche, lo máximo que dura una. Pasado ese momento queda por regularizar: no impide iniciar otra, la cierra coordinación con motivo y el mes no se cierra hasta entonces. El mes es el del día en que empezó de verdad. `ux_cph_tutor_abierta_dia` impide dos abiertas del mismo día.

## Una clase, un registro

- Una clase por hora sin cita no se pone encima del calendario, ni una cita encima de ella (062 y 064).
- La clase de una cita se cobra al confirmar su declaración; el parte no la vende.
- Con venta vigente, una clase no cambia de horario, tutor ni alumno.
- Quien escribe en `clase_por_hora` o `transaccion_venta` por una cita lo declara con `cpa.agenda_motor` en su transacción.
- Orden de bloqueos: turno de la agenda, clases, alumno. `trg_agenda_turno` lo toma antes que las filas en toda tabla de la agenda; quien haga `SELECT … FOR UPDATE` sobre ellas llama antes a `fn_agenda_turno()`.
- Anular una venta toma, en este orden, turno de la agenda, mercadería, asiento y turno de la caja. Vender toma los mismos sin la agenda, y cerrar la caja solo el último.

## Precio acordado

`AcuerdosService` calcula la rebaja y es el mismo cálculo al agendar, al editar (`acuerdos`) y aparte (`RebajasService`). Se envía el total acordado y reemplaza al anterior. Hasta el límite vale en el momento; el resto lo calcula `fn_rebaja_por_autorizar` (078) y lo decide administración con `rebajas/resolver`. Si la clase ya se cerró, `UnionCobro.resolverRebaja` guarda otra versión de lo declarado.
