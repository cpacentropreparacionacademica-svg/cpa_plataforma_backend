# Gestión contable

Crear el año, corregir la primera apertura, cerrarlo y reabrirlo. Las reglas que no pueden fallar están en la base (migraciones 080-082).

| Archivo                                      | Qué hace                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------------------- |
| `gestiones.service.ts`                       | Crear, cambiar fechas y consultar                                                  |
| `apertura.service.ts`                        | Corregir el balance de la primera gestión y registrar ajustes                      |
| `control.puntos.ts`, `control.service.ts`    | Lista de control. Los puntos de citas y cobros solo aparecen si existen sus tablas |
| `calculo-cierre.service.ts`                  | Vista previa: no escribe. Su `huella` obliga a cerrar lo mismo que se vio          |
| `cierre.service.ts`, `reapertura.service.ts` | El paquete de asientos y sus inversos                                              |
| `balances.service.ts`, `cierres.lectura.ts`  | Balance de apertura y de cierre, y su Excel                                        |

- Un asiento solo entra a un mes cerrado como parte de un paquete, y al confirmar se comprueba que el paquete esté completo.
- Los asientos del paquete no tocan las partidas abiertas: cada deuda conserva su documento y su fecha al cambiar de año.
  `scripts/migrate-prod.js` ajusta esos disparadores al final, sin importar el orden en que se instalen las migraciones.
- Con una clase abierta dentro de la gestión no se cierra: lo comprueban la lista de control y la base.
  Con la gestión cerrada tampoco se abre una clase de esas fechas.
- Lo anterior a la primera gestión no cuenta en el resultado del año: se avisa y se traslada a acumulados. Con esa gestión cerrada ya no entra.
- Las cuentas de resultado se eligen en «Cuentas operativas» (`RESULTADO_GESTION`, `RESULTADO_ACUMULADO`), no en el código.
