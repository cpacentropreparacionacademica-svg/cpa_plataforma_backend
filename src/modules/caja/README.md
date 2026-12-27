# Caja de tienda

Vender y anular son procesos de contabilidad. Aquí el cajero ve lo suyo y cierra su día, y el contador controla los cierres.

- `caja/*`: lo propio. De quién es lo dice la sesión.
- `cierres-caja/*`: lo de todos, con `CAJA.CIERRES.VER`, `.REVISAR` y `.REABRIR`.

## Cómo se cierra

1. El cajero envía el efectivo contado y, si quiere, el fondo de cambio con el que empezó (cero si no lo dice).
2. El servidor toma el turno exclusivo de esa caja (cajero, tienda y día) y espera a las ventas y anulaciones en curso.
3. Lo cobrado se suma de `contabilidad.v_movimiento_caja`. Lo esperado en el cajón es fondo + cobrado − anulado. Los movimientos contados se guardan en `cierre_caja_movimiento`.
4. Si no cuadra, el motivo es obligatorio.
5. Al confirmar, la base comprueba que el cierre coincida con los movimientos de la caja (`fn_comprobar_cierre_caja`).

La venta y la anulación toman el turno compartido con un trigger, así que vale para cualquier camino que las escriba. Un movimiento que no está entre los contados es posterior: se deduce, no se anota.

El efectivo de la caja con el que se pagó una compra o una deuda (`caja_salida`) aparece como `SALIDA`, y como `DEVOLUCION` si ese pago se anula. Toma el mismo turno.

Un cierre no se edita. Se revisa, y vuelve a pedir revisión si aparecen más movimientos posteriores. O se reabre con motivo: queda como `REABIERTO` y el cajero cierra con otro documento. Reabrir es solo de dirección, como los periodos. Nadie revisa ni reabre su propia caja.

`cierres-caja/sin-cerrar` lista las cajas con movimientos y sin cierre vigente, por día. Sale de los movimientos: nadie la mantiene.
Sin decir desde cuándo trae los últimos 31 días y, más atrás, las que tengan efectivo desde el primer cierre que se hizo.

La caja de quien ya no está la cierra contabilidad o dirección (`POST cierres-caja/cerrar`), con motivo y nunca la propia. Queda escrito quién fue (`cerrado_por`), y el check lo da otra persona. Mientras su cajero pueda entrar, la de hoy la cierra él; la de un día pasado, cualquiera de los dos.

## Punto de unión con contabilidad

La diferencia se guarda y se muestra, y **no genera asiento**. Si se decide contabilizarla, el lugar es `RevisionCierresService.revisar`, dentro de su transacción y con su `manager`: ahí ya están el turno de la caja, la fila bloqueada y la persona que aprueba. Hará falta:

- una cuenta de faltantes y otra de sobrantes en `configuracion_cuenta_operativa`;
- una columna `id_transaccion` en `cierre_caja`, y agregarla a lo que `fn_proteger_cierre_caja` deja cambiar al revisar;
- revertir ese asiento al reabrir.

El efectivo en manos de tutores es otro circuito y no pasa por esta caja: `v_movimiento_caja` solo lee ventas `VENTA_PRODUCTO_TIENDA`, paquetes de horas y cobros de ventanilla.

## Paquetes de horas

La caja también vende paquetes (`POST /api/contabilidad/paquetes`). Lo cobrado aparece en `v_movimiento_caja` como `COBRO` con `id_paquete`, desde que se vende: el dinero está en el cajón aunque contabilidad lo confirme otro día. Corregir o anular agrega movimientos; no cambia los anteriores. `GET /api/caja/paquetes` trae solo los propios.

## Cobrar en caja

`caja/cobrar/*`, `caja/cobros` y `caja/rebajas` viven en `cobros/caja`: ahí están las reglas (ver su README). Lo cobrado entra a esta caja al momento, como `COBRO` con `id_cobro`, y el cierre lo cuenta igual que una venta. Corregir y anular agregan movimientos con la fecha de hoy. Quien cobra sin cerrar una caja (contabilidad) no tiene tienda: lo suyo no aparece aquí.
