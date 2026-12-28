# Avisos

Rutas de la propia sesión, sin permiso adicional. La persona sale de la sesión: ninguna ruta recibe de quién son los avisos.

| Ruta                                                                                                                 | Para qué                                                                                               |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `GET /api/avisos?limite=30&antes_de=<id>`                                                                            | Bandeja, del más nuevo al más viejo                                                                    |
| `POST /api/avisos/leer` `{ids: [...]}` o `{todos: true}`                                                             | Marca como leídos y devuelve `{no_leidos}`                                                             |
| `GET` y `PUT /api/avisos/preferencias`                                                                               | Qué avisos quiere y con cuánta anticipación. `PUT` admite solo lo que cambia                           |
| `GET /api/avisos/llave`                                                                                              | `{web, ios}`: la llave pública o `null`, y si el iPhone está encendido                                 |
| `POST /api/avisos/dispositivos` `{canal: 'WEB', endpoint, p256dh, auth, nombre?}` o `{canal: 'IOS', token, nombre?}` | Registra este equipo para la persona de la sesión                                                      |
| `POST /api/avisos/dispositivos/quitar` `{endpoint}` o `{token}`                                                      | Lo quita. Responde igual si no existía                                                                 |
| `POST /api/avisos/prueba`                                                                                            | Envía un aviso de prueba a los equipos propios. `{dispositivos, enviados}`. Uno por minuto: antes, 429 |

La bandeja llega así: `data: {no_leidos, data: [{id, tipo, titulo, texto, enlace, creado, leido}]}`. `creado` y `leido` son instantes UTC.

## Tipos

| `tipo`             | Cuándo                                                                     | A quién              |
| ------------------ | -------------------------------------------------------------------------- | -------------------- |
| `CLASE_PRONTO`     | `minutos_antes` del inicio (15 si no se cambia)                            | Tutor y coordinación |
| `CLASE_EMPIEZA`    | A la hora. No al tutor que ya la inició                                    | Tutor y coordinación |
| `CLASE_NO_INICIO`  | 5 minutos después de la hora si sigue programada                           | Coordinación         |
| `FALTA_ASISTENCIA` | 15 minutos después de una clase de curso con matriculados y sin asistencia | Tutor y coordinación |
| `FALTA_CERRAR`     | 15 minutos después de una clase por hora que sigue abierta                 | Tutor y coordinación |
| `CURSO_TERMINA`    | Desde 7 días antes de la última clase, entre las 08:00 y las 20:00         | Coordinación         |
| `PROMESA_VENCE`    | Desde las 16:00 del día en que un alumno prometió pagar, si no pagó        | Quien cobra deudas   |
| `CLASE_ASIGNADA` | Al crearle una o varias clases, al pasárselas, o al volver a él | Tutor que la recibe |
| `CLASE_QUITADA`    | Al pasar sus clases a otra persona                                         | Tutor que la deja    |
| `CLASE_MOVIDA` | Al cambiar la hora o el día de sus clases; una vez aunque sean varias | Su tutor |
| `CLASE_CANCELADA` | Al cancelar o suspender sus clases, al deshacer su creación, o al cambiar los días del curso; una vez aunque sean varias | Tutor que la tenía |
| `CLASE_REPUESTA`   | Al deshacer esa cancelación | Tutor que la tenía |
| `PRUEBA`           | Al pedirlo, con su próxima clase                                                                 | Quien lo pide        |

Coordinación es quien puede iniciar o cerrar en lugar del tutor (`SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR`). Quien es tutor y coordina recibe uno solo. Varias clases a la misma hora son un solo aviso.

Los pendientes se avisan hasta un día después; al tutor, solo mientras puede resolverlos. `CLASE_NO_INICIO` dice por qué: el tutor tiene otra clase abierta, el mes está cerrado o pasó su hora.

Los de cambio de tutor salen igual si el cambio se hace en el calendario o en la pantalla «Clases», y no llegan a quien lo hace.

Si la clase se mueve, se cancela o el pendiente se resuelve, el aviso deja de verse y no se envía; si resumía varias, se reescribe con las que quedan sin volver a sonar. Si vuelve a ser cierto, se avisa otra vez.

`PROMESA_VENCE` va a quien tiene `CONTABILIDAD.COBRANZA.GESTIONAR` y `CONTABILIDAD.DEUDA_ALUMNO.READ`, con la preferencia `pendientes`. Uno por promesa y persona. Si el servidor estuvo apagado, sale hasta las 20:00 del día siguiente. Si paga o promete otro día, deja de verse. Sale con la misma condición que «para llamar hoy»: si ya se habló con el alumno después de las 16:00, no se avisa ese día. El día mismo dice que vence hoy; después, que venció.

## Enlaces

Siempre una ruta de la web: `/calendario?cita=<id>`, `/calendario?curso=<id de la clase>`, `/tutor/cursos/<id de la clase>` (tutor) y, si resume varias, `/calendario?fecha=AAAA-MM-DD`. El de una promesa: `/contabilidad/deudas/<id del alumno>`.

## Lo que recibe el equipo

- Web Push, ya descifrado: `{id, tipo, titulo, texto, enlace}`.
- iPhone: `{aps: {alert: {title, body}, sound}, id, tipo, enlace}`.

El texto no lleva nombres de personas ni importes: se lee en una pantalla bloqueada.

## Encenderlos

Sin estas variables la bandeja funciona igual y no sale nada del servidor.

| Variable                                                    | Qué es                                                                                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `AVISOS_WEB_PUBLICA`, `AVISOS_WEB_PRIVADA`                  | Pareja VAPID en base64url. Si se cambia, cada navegador debe activar los avisos otra vez                                     |
| `AVISOS_WEB_CONTACTO`                                       | Una dirección `https://` de la plataforma                                                                                    |
| `APNS_LLAVE`, `APNS_ID_LLAVE`, `APNS_ID_EQUIPO`, `APNS_APP` | Contenido del `.p8` (admite `\n` escritos), su identificador, el del equipo y el de la aplicación                            |
| `APNS_ENTORNO`                                              | `produccion` (TestFlight y App Store, lo normal) o `pruebas` (instalada desde Xcode; exige una llave que admita ese entorno) |
| `RELOJ_ACTIVO`                                              | `no` apaga el reloj: las clases no inician solas ni se avisa                                                                 |

La pareja VAPID se crea una sola vez, en un equipo de confianza, y se guarda solo en el panel de variables:

```sh
node -e "const c=require('crypto').createECDH('prime256v1');c.generateKeys();console.log('AVISOS_WEB_PUBLICA='+c.getPublicKey('base64url'));console.log('AVISOS_WEB_PRIVADA='+Buffer.from(c.getPrivateKey('hex').padStart(64,'0'),'hex').toString('base64url'))"
```

El principal y el espejo usan las mismas variables. Si un valor no es válido, su canal queda apagado, la API arranca y lo dice en el registro.
