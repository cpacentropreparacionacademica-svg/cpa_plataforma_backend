import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DineroService } from './dinero.service';
import { centavos } from './dominio/importe';
import { Fila } from './registro.service';

/**
 * Por qué el valor del inventario no es el saldo de su cuenta en el mayor.
 *
 * inventario - mayor = sin asiento + marcado como ya registrado - asientos sin existencias.
 * Lo que no explican esas tres partes se muestra aparte: debería ser cero.
 */
@Injectable()
export class InventarioYMayorService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly dinero: DineroService,
  ) {}

  async comparar() {
    const general = await this.dinero.cuenta(this.dataSource.manager, 'EXISTENCIAS_PRODUCTO_TIENDA');
    // Una sola lectura: con ventas a la vez, dos consultas compararían momentos distintos.
    const [{ cuentas, asientos }] = (await this.dataSource.query(
      `WITH valor AS (
         SELECT COALESCE(b.id_cuenta_existencias, $1::bigint) AS id_cuenta, v.*
           FROM contabilidad.v_valor_existencias v JOIN inventario.bien b USING (id_bien)
       ), usadas AS (
         SELECT $1::bigint AS id_cuenta UNION SELECT id_cuenta_existencias FROM inventario.bien WHERE id_cuenta_existencias IS NOT NULL
       ), mayor AS (
         SELECT m.id_cuenta, m.id_transaccion, sum(m.debe - m.haber) AS neto
           FROM contabilidad.v_movimiento_contable m JOIN usadas USING (id_cuenta) GROUP BY 1, 2
       ), respaldo AS (
         SELECT id_cuenta, id_transaccion, sum(valor) AS neto FROM valor WHERE id_transaccion IS NOT NULL GROUP BY 1, 2
       ), solo_asiento AS (
         SELECT m.id_cuenta, m.id_transaccion, m.neto - COALESCE(r.neto, 0) AS neto
           FROM mayor m LEFT JOIN respaldo r USING (id_cuenta, id_transaccion) WHERE m.neto <> COALESCE(r.neto, 0)
       ), existencias AS (
         SELECT COALESCE(b.id_cuenta_existencias, $1::bigint) AS id_cuenta, sum(s.valor_total) AS valor
           FROM inventario.v_stock_bien s JOIN inventario.bien b USING (id_bien) GROUP BY 1
       ), por_cuenta AS (
         SELECT c.id_cuenta, c.codigo, c.nombre_cuenta AS nombre, COALESCE(e.valor, 0)::numeric(18,2) AS inventario,
                COALESCE((SELECT sum(neto) FROM mayor WHERE id_cuenta = c.id_cuenta), 0)::numeric(18,2) AS mayor,
                COALESCE((SELECT sum(valor) FROM valor WHERE id_cuenta = c.id_cuenta AND NOT documentado), 0)::numeric(18,2) AS sin_asiento,
                COALESCE((SELECT sum(valor) FROM valor WHERE id_cuenta = c.id_cuenta AND decision = 'YA_REGISTRADO'), 0)::numeric(18,2) AS ya_registrado,
                COALESCE((SELECT sum(neto) FROM solo_asiento WHERE id_cuenta = c.id_cuenta), 0)::numeric(18,2) AS asientos_sin_existencias
           FROM usadas u JOIN contabilidad.cuenta c USING (id_cuenta) LEFT JOIN existencias e USING (id_cuenta)
       )
       SELECT (SELECT json_agg(json_build_object('id_cuenta', id_cuenta::text, 'codigo', codigo, 'nombre', nombre,
                 'inventario', inventario::text, 'mayor', mayor::text, 'sin_asiento', sin_asiento::text,
                 'ya_registrado', ya_registrado::text, 'asientos_sin_existencias', asientos_sin_existencias::text) ORDER BY codigo)
                 FROM por_cuenta) AS cuentas,
              (SELECT json_agg(a) FROM (
                 SELECT s.id_transaccion::text AS id_transaccion, t.fecha_transaccion AS fecha, t.glosa, s.neto::float8 AS importe
                   FROM solo_asiento s JOIN contabilidad.transaccion t USING (id_transaccion)
                  ORDER BY t.fecha_transaccion DESC, s.id_transaccion DESC LIMIT 100) a) AS asientos`,
      [general],
    )) as [{ cuentas: Fila[] | null; asientos: Fila[] | null }];

    const data = (cuentas ?? []).map((fila) => {
      const parte = (nombre: string) => centavos(fila[nombre]);
      const diferencia = parte('inventario') - parte('mayor');
      const explicada = parte('sin_asiento') + parte('ya_registrado') - parte('asientos_sin_existencias');
      return {
        id_cuenta: fila.id_cuenta,
        codigo: fila.codigo,
        nombre: fila.nombre,
        inventario: parte('inventario') / 100,
        mayor: parte('mayor') / 100,
        diferencia: diferencia / 100,
        sin_asiento: parte('sin_asiento') / 100,
        ya_registrado: parte('ya_registrado') / 100,
        asientos_sin_existencias: parte('asientos_sin_existencias') / 100,
        sin_explicar: (diferencia - explicada) / 100,
      };
    });
    return { success: true, message: 'Inventario y mayor.', data: { cuentas: data, asientos: asientos ?? [] } };
  }
}
