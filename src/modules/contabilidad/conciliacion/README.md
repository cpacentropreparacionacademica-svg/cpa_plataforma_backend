# Conciliación de banco y QR

Compara el extracto del banco con las cuentas de banco y QR del libro. El efectivo no entra: se arquea en el cierre de caja.

## Piezas

- `extracto/`: lee el archivo (xlsx, xls, csv o tabla HTML), reconoce sus columnas y las comprueba con el saldo corrido. El archivo no se guarda; sí su huella y sus movimientos.
- `motor/`: funciones puras, sin base de datos. Reciben los movimientos y devuelven propuestas y avisos.
- `clases-de-asiento.ts`: contra qué cuentas se registra cada cosa que solo está en el banco.
- `motor/devueltos.ts`: un cobro y su devolución con otro asiento, para proponerlos juntos.
- `extracto/referencia.ts`: qué columna identifica el pago y cuál solo numera las filas.
- `aparte.ts`: los Excel y los cálculos grandes corren en otro hilo, con tope de memoria y tiempo, para no detener la API.
- `espera-del-banco.ts`: si el extracto ya cubre todos los días en que pudo llegar un pago por QR. Lo usa `cobros/por-revisar/en-banco.ts`.
- `fuentes.ts`: de dónde salen las personas y referencias de cada asiento. Las consultas de cobros con QR, paquetes y feriados se usan solas cuando existen sus tablas.
- `aprendizaje.ts`, `reglas.service.ts`: quién paga por quién y qué detalles son comisión, ITF o traspaso.
- `propuestas`, `emparejamientos`, `asientos-del-banco`, `cierre-bancario`, `cuentas-bancarias`: las rutas.

## Reglas que no se negocian

- **Seguro** exige la referencia, y que nada la contradiga: ni otro pago igual de bueno, ni otra persona (la conozca CPA o no), ni otro monto, ni que el banco use ese número en varios pagos. El nombre, el monto o la fecha solos dan, como mucho, «probable». Lo aprendido nunca asienta ni confirma.
- Un grupo solo se guarda si el banco y el libro suman lo mismo. Lo comprueba también la base.
- Las propuestas se calculan al pedirlas y llevan `huella`: confirmar los seguros con datos viejos se rechaza.
- Lo que cambia una cuenta bancaria toma su turno (`fn_conciliacion_turno`): dos personas no concilian lo mismo.
- Revertir un asiento ya conciliado se permite: el banco sigue teniendo ese dinero, así que el reverso queda en tránsito y a la vista hasta que se explique.
- Repetidos: se compara cuántas veces aparece cada movimiento por día. Dos pagos iguales del mismo día son dos; si no se distinguen de un repetido, decide la persona.
- Meses: se cierran en orden, y solo Dirección reabre el último, si no lo cerró la misma persona.

## Medir la calidad

`MEDIR=1 npx jest --runTestsByPath test/etapa5/conciliacion/calidad.spec.ts` inventa extractos en siete formatos y cuenta aciertos. La prueba falla con un solo «seguro» equivocado. `volumen.spec.ts` mide 10.000 filas.
