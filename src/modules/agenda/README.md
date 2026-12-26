# Agenda

Citas de uno o varios alumnos, series, choques, dictado y calendario por rango. Contrato de la API en Swagger (`/api/tutor/*` y `/api/agenda/*`, mismas formas).

## Quién guarda qué

| Tabla              | Verdad que guarda                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `cita`             | Cuándo, dónde, con quién y en qué estado. `version_registro` sube con cualquier cambio                                          |
| `cita_estudiante`  | Precio congelado, descuento, asistencia y cargo de cada alumno                                                                  |
| `clase_por_hora`   | La clase **dictada**: horas reales. Nace al iniciar, una sola por cita, y de ahí se paga al tutor. No repite precios ni alumnos |
| `agenda_ocupacion` | Quién está ocupado. La derivan triggers de `cita`, `cita_estudiante` y `clase_curso`; `ex_agenda_ocupacion` impide el choque    |
| `cita_evento`      | Historial. Solo se agrega                                                                                                       |
| `cita_operacion`   | Antes y después de cada operación, para deshacerla                                                                              |
| `cita_cierre`      | Hora en que se abrió el cierre, borrador y lo declarado al enviar                                                               |

## Cómo escribe

Todo pasa por `MotorAgendaService.ejecutar`: una transacción con idempotencia que primero toma el turno de la agenda (`fn_agenda_turno`) y después lee. Así lo comprobado sigue siendo cierto al guardar y dos series que se cruzan esperan en vez de interbloquearse. Dentro del trabajo se usa siempre `turno.manager`: pedir otra conexión agota el grupo cuando hay muchas personas a la vez.

La hora es `fn_agenda_ahora()`: la del servidor, en La Paz. Las pruebas la reemplazan para fijar el reloj.

`UnionCobro` y `EstadoCitaService` son lo único que otro módulo debe usar.

## Conectar la declaración de cobro (etapa 4)

1. Extender `UnionCobro` y reemplazar a `SinDeclaracion` en `AgendaModule`:

   ```ts
   @Injectable()
   export class DeclaracionCobro extends UnionCobro {
     async registrar(manager: EntityManager, hecho: HechoAgenda) {
       // Mismo manager que cierra la clase: si esto lanza, la clase sigue en curso.
       await this.validarCuadre(manager, hecho);
       await this.guardar(manager, hecho); // número: fn_siguiente_numero('DC', fecha)
     }
     // retirar, leer y saldos
   }
   ```

2. `registrar` se llama con `origen`:
   - `CLASE` al cerrar, corregir o registrar dictada: `hecho.alumnos` trae lo declarado. Al corregir ya existe una declaración de esa cita: va una versión nueva.
   - `FALTA` y `CANCELACION_TARDIA`: lo cobrable de cada alumno está en `cita_estudiante.cargo` y lo del tutor en `cita.pago_tutor_cargo`.
3. La bandeja del contador llama a `EstadoCitaService.confirmar`, `observar` o `devolver` con el `manager` de **su** transacción, junto con el asiento. Una cancelación tardía sigue `CANCELADA`: se confirma su declaración, no la cita.
4. Orden de bloqueos: primero el turno de la agenda y después los periodos o cuentas. `EstadoCitaService` toma el turno, así que se llama antes de escribir el asiento.
5. Lo cerrado antes de la etapa 4 tiene lo declarado en `cita_cierre.enviado`.

El cuadre, el saldo de paquete y la referencia de QR repetida se validan en `registrar`. Aquí solo se comprueba la forma.

## Hora de fin

De la hora real de fin se paga al tutor. Vale la primera vez que alguien tocó terminar (`cita_cierre.hora_fin`); abrir el cierre otra vez no la cambia. Otra hora exige una corrección con motivo, que queda en `cita.fin_anotado`, en `correccion_fin` y en el historial (`HoraFinService`).

## Precio y pago por hora

- Alumno: `fn_tarifa_clase`. Tutor: `fn_pago_hora_tutor`, que da su pago propio o, si está vacío, el general (`pago_tutor_general`) de la fecha de la clase. Cero es cero a propósito.
- La cita guarda los dos valores al crearse. Solo se recalcula el pago si cambian la fecha o el tutor.
- Los montos son datos con vigencia. El código no tiene ninguno.

## Clases que nadie cerró

`fn_limite_de_la_clase` dice hasta cuándo puede seguir en curso una clase: su día o, si cruza la medianoche, lo máximo que dura una. Pasado ese momento queda por regularizar: no impide iniciar otra, la cierra coordinación con motivo y el mes no se cierra hasta entonces. El mes es el del día en que empezó de verdad. `ux_cph_tutor_abierta_dia` impide dos abiertas del mismo día.

## Una clase, un registro

- Una clase por hora sin cita no se pone encima del calendario, ni una cita encima de ella (062 y 064).
- La clase de una cita se cobra al confirmar su declaración; el parte no la vende.
- Con venta vigente, una clase no cambia de horario, tutor ni alumno.
- Quien escribe en `clase_por_hora` o `transaccion_venta` por una cita lo declara con `cpa.agenda_motor` en su transacción.
- Orden de bloqueos: turno de la agenda, clases, alumno. `trg_agenda_turno` lo toma antes que las filas en toda tabla de la agenda; quien haga `SELECT … FOR UPDATE` sobre ellas llama antes a `fn_agenda_turno()`.
- Anular una venta toma, en este orden, turno de la agenda, mercadería, asiento y turno de la caja. Vender toma los mismos sin la agenda, y cerrar la caja solo el último.
