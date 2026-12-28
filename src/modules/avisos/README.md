# Reloj y avisos

Lo que pasa solo cuando llega la hora: iniciar clases, avisar y enviar. Rutas, tipos y variables en `docs/endpoints/avisos.md`.

## Una vuelta

`RelojService` da una cada 30 segundos en cada API. Toma el turno `(6001, 2)` sin esperar; si lo tiene otra API, no hace nada.

1. Clases de curso: `Programada` pasa a `En curso`. No escribe asistencia: de ella se paga y la marca una persona.
2. Citas: `DictadoService.iniciarSola`, por el mismo motor y con las mismas reglas que el botón. Queda sin autor y con `iniciada_sola`.
3. Corrige los avisos: suelta las clases de las que ya no es cierto, retira el que se queda sin ninguna y vuelve a escribir los demás como está la agenda ahora. No suenan otra vez. Si algo vuelve a ser cierto, se avisa de nuevo.
4. Escribe los que faltan (`avisos.sql.ts`).

La cola se envía aparte, al terminar la vuelta: un servicio de avisos lento no retrasa los inicios.

Nada guarda por dónde iba: cada vuelta compara la agenda de ahora con lo ya hecho. Por eso una caída no pierde ni repite. El turno ahorra trabajo, pero lo que impide duplicar es el estado de la clase y la clave de `aviso_clase`.

Cada clase va en su transacción: si una falla, las demás siguen.

## Quién guarda qué

| Tabla               | Verdad que guarda                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `aviso`             | La bandeja de cada persona. Se borra a los 90 días                                           |
| `aviso_clase`       | De qué clase y hora habla cada aviso. Su clave impide repetirlo                              |
| `aviso_promesa`     | De qué promesa de pago habla. Aparte, para que la versión anterior del servidor no la retire |
| `aviso_preferencia` | Qué quiere recibir cada quien. Sin fila, los valores por defecto                             |
| `aviso_dispositivo` | A dónde se envía. Un trigger de `seguridad.sesion` lo borra al cerrarla                      |
| `aviso_envio`       | Un envío por aviso y equipo, con sus intentos                                                |

## Envío

- `Transporte` es la única puerta a internet. Las pruebas la reemplazan.
- `endpointConocido` se comprueba al registrar y otra vez al enviar. No se siguen redirecciones.
- Cada envío se aparta con `SKIP LOCKED` por dos minutos: si la API cae a la mitad, otra lo retoma.
- Cada dirección del servicio tiene 8 s para conectar (Node da 250 ms y Apple no alcanza) y el envío entero, 20 s. Si nadie respondió, el siguiente abre otra conexión.
- Borran el equipo: 404 y 410 del navegador; 410, `BadDeviceToken` y `Unregistered` del iPhone. Un 403 es de las llaves: ni lo borra ni se repite. 429, 5xx o sin respuesta: cuatro intentos (30 s, 2 min, 8 min). Lo demás no se repite.
- El registro del servidor no escribe direcciones ni textos.
