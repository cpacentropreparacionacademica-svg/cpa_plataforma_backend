import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { exigirFecha, hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { conflicto, Fila, invalido, leerId } from '../gestion/gestion.comun';
import {
  aTexto,
  aTextoONulo,
  CENTIMOS,
  CuentaBancaria,
  leerCuenta,
  leerEntero,
  leerIds,
  leerLista,
} from './conciliacion.comun';
import { limpiar } from './texto';

/** Alrededor del primer extracto se busca lo que quedó en camino. Más lejos, con `desde` y `hasta`. */
const DIAS_DE_PARTIDA = 60;
const MAX_PARTIDAS = 1000;

/** Cuentas reales del banco y las cuentas contables que reúne cada una. */
@Injectable()
export class CuentasBancariasService {
  constructor(private readonly dataSource: DataSource) {}

  async listar() {
    const cuentas = (await this.dataSource.query(
      `SELECT id_cuenta_bancaria::text AS id FROM contabilidad.cuenta_bancaria ORDER BY activa DESC, lower(nombre)`,
    )) as Array<{ id: string }>;
    const data = [];
    for (const { id } of cuentas) data.push(await this.detallar(this.dataSource.manager, id));
    return { success: true, data };
  }

  /** Cuentas contables que todavía no son de ningún banco. Las del cobro por QR y el banco se sugieren. */
  async disponibles() {
    const data = await this.dataSource.query(
      `SELECT c.id_cuenta::text, c.codigo, c.nombre_cuenta AS nombre, EXISTS (
              SELECT 1 FROM contabilidad.configuracion_cuenta_operativa o WHERE o.id_cuenta = c.id_cuenta
                AND o.codigo IN ('CANAL_COBRO_QR', 'CANAL_PAGO_TRANSFERENCIA')) AS sugerida
         FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
        WHERE g.sub_tipo = 'ACTIVO' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
          AND NOT EXISTS (SELECT 1 FROM contabilidad.cuenta_bancaria_libro l WHERE l.id_cuenta = c.id_cuenta)
          AND NOT EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa o
                           WHERE o.id_cuenta = c.id_cuenta AND o.codigo = 'CANAL_COBRO_EFECTIVO')
        ORDER BY 4 DESC, c.codigo`,
    );
    return { success: true, data };
  }

  async crear(body: Fila, usuario?: string) {
    const datos = this.leer(body);
    return this.guardar(async (manager) => {
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.cuenta_bancaria (nombre, terminacion, dias_aviso, dias_ventana, creado_por)
         VALUES ($1, $2, $3, $4, $5) RETURNING id_cuenta_bancaria::text AS id`,
        [datos.nombre, datos.terminacion, datos.dias_aviso, datos.dias_ventana, usuario ?? null],
      )) as Array<{ id: string }>;
      await this.vincular(manager, id, datos.cuentas, datos.principal);
      return { success: true, message: 'Cuenta bancaria registrada.', data: await this.detallar(manager, id) };
    });
  }

  async editar(idCuenta: string, body: Fila) {
    const datos = this.leer(body);
    const version = leerEntero(body?.version_fila, 'version_fila', 1, 2 ** 31 - 1);
    const activa = body?.activa !== false;
    return this.guardar(async (manager) => {
      const { id } = await leerCuenta(manager, idCuenta);
      await manager.query(`SELECT contabilidad.fn_conciliacion_turno($1)`, [id]);
      const [, cambiadas] = (await manager.query(
        `UPDATE contabilidad.cuenta_bancaria SET nombre = $3, terminacion = $4, dias_aviso = $5, dias_ventana = $6, activa = $7
          WHERE id_cuenta_bancaria = $1 AND version_fila = $2`,
        [id, version, datos.nombre, datos.terminacion, datos.dias_aviso, datos.dias_ventana, activa],
      )) as [unknown, number];
      if (!cambiadas) {
        throw conflicto('VERSION_DESACTUALIZADA', 'Otra persona cambió esta cuenta. Vuelve a cargarla.');
      }
      await this.vincular(manager, id, datos.cuentas, datos.principal);
      return { success: true, message: 'Cuenta bancaria actualizada.', data: await this.detallar(manager, id) };
    });
  }

  /** Movimientos del libro alrededor del primer extracto: lo que el banco aún no reflejaba y los ajustes de partida. */
  async partidas(idCuenta: string, query: Fila = {}) {
    const cuenta = await leerCuenta(this.dataSource.manager, idCuenta);
    const pedido = (campo: string) => (query[campo] ? exigirFecha(query[campo], campo) : null);
    const [desde, hasta] = [pedido('desde'), pedido('hasta')];
    const [rango] = (await this.dataSource.query(
      `SELECT COALESCE($2::date, $1::date - $4::int)::text AS desde, COALESCE($3::date, $1::date + $4::int)::text AS hasta`,
      [cuenta.desde, desde, hasta, DIAS_DE_PARTIDA],
    )) as Array<{ desde: string | null; hasta: string | null }>;
    if (rango.desde && rango.hasta && rango.desde > rango.hasta) {
      throw invalido('hasta', 'La fecha final no puede ser anterior a la inicial.');
    }
    const [resumen] = (await this.dataSource.query(
      `SELECT ${CENTIMOS('diferencia_inicial')} AS diferencia FROM contabilidad.fn_conciliacion_resumen($1, COALESCE($2::date, current_date))`,
      [cuenta.id, cuenta.desde],
    )) as Array<{ diferencia: number | null }>;
    const movimientos = (await this.dataSource.query(
      `SELECT v.id_movimiento::text, v.id_transaccion::text, v.fecha::text, v.glosa, v.importe::text, p.trato
         FROM contabilidad.v_libro_banco v LEFT JOIN contabilidad.conciliacion_partida_inicial p USING (id_movimiento)
        WHERE v.id_cuenta_bancaria = $1 AND (p.trato IS NOT NULL OR (v.id_grupo IS NULL AND v.fecha BETWEEN $2 AND $3))
        ORDER BY v.fecha DESC, v.id_movimiento DESC LIMIT $4`,
      [cuenta.id, rango.desde, rango.hasta, MAX_PARTIDAS + 1],
    )) as Fila[];
    return {
      success: true,
      data: {
        desde: cuenta.desde,
        saldo_inicial: aTextoONulo(cuenta.saldo_inicial),
        diferencia: aTextoONulo(resumen?.diferencia ?? null),
        rango,
        hay_mas: movimientos.length > MAX_PARTIDAS,
        movimientos: movimientos
          .slice(0, MAX_PARTIDAS)
          .map((m) => ({ ...m, anterior: String(m.fecha) < String(cuenta.desde) })),
      },
    };
  }

  async marcarPartidas(idCuenta: string, body: Fila) {
    const partidas = leerLista(body?.partidas, 'partidas', 500).map((partida) => {
      const trato = partida.trato ?? null;
      if (trato !== null && trato !== 'EN_TRANSITO' && trato !== 'AJUSTE_INICIAL') {
        throw invalido('trato', 'Elige si estaba en tránsito o si corrige el saldo de partida.');
      }
      return { id: leerId(partida.id_movimiento, 'id_movimiento'), trato };
    });
    await this.guardar(async (manager) => {
      const cuenta = await leerCuenta(manager, idCuenta, true);
      const filas = (await manager.query(
        `SELECT id_movimiento::text AS id, fecha < $3::date AS antes FROM contabilidad.v_libro_banco
          WHERE id_cuenta_bancaria = $1 AND id_movimiento = ANY ($2::bigint[])`,
        [cuenta.id, partidas.map(({ id }) => id), cuenta.desde],
      )) as Array<{ id: string; antes: boolean | null }>;
      const antes = new Map(filas.map((fila) => [fila.id, fila.antes]));
      partidas.forEach(({ id, trato }, index) => {
        if (antes.get(id) == null)
          throw invalido('id_movimiento', 'Ese movimiento no es de esta cuenta.', undefined, index);
        // Lo que estaba en tránsito es anterior al extracto; lo que corrige el saldo se registró después.
        if (trato && antes.get(id) !== (trato === 'EN_TRANSITO')) {
          throw invalido(
            'trato',
            'En tránsito es para lo anterior al primer extracto; ajuste, para lo posterior.',
            undefined,
            index,
          );
        }
      });
      await manager.query(
        `DELETE FROM contabilidad.conciliacion_partida_inicial WHERE id_movimiento = ANY ($1::bigint[])`,
        [partidas.map(({ id }) => id)],
      );
      await manager.query(
        `INSERT INTO contabilidad.conciliacion_partida_inicial (id_movimiento, id_cuenta_bancaria, trato)
         SELECT x.id, $1, x.trato FROM json_to_recordset($2::json) x(id bigint, trato text) WHERE x.trato IS NOT NULL`,
        [cuenta.id, JSON.stringify(partidas)],
      );
    });
    return this.partidas(idCuenta);
  }

  private async guardar<T>(trabajo: (manager: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction(trabajo);
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
  }

  private leer(body: Fila) {
    const nombre = limpiar(body?.nombre, 80);
    if (nombre.length < 3)
      throw invalido('nombre', 'Escribe el nombre de la cuenta: el banco y para qué se usa.', 'DATO_OBLIGATORIO');
    if (/\d{7,}/.test(nombre.replace(/[\s.-]/g, ''))) {
      throw invalido('nombre', 'No escribas el número de cuenta completo: basta con cómo termina.');
    }
    const terminacion = String(body?.terminacion ?? '').trim() || null;
    if (terminacion && !/^\d{2,4}$/.test(terminacion)) {
      throw invalido('terminacion', 'Escribe solo los últimos dígitos de la cuenta, de 2 a 4.');
    }
    const cuentas = leerIds(body?.cuentas, 'cuentas', 20);
    if (!cuentas.length) throw invalido('cuentas', 'Elige al menos una cuenta contable.', 'DATO_OBLIGATORIO');
    const principal = body?.id_cuenta_principal ? leerId(body.id_cuenta_principal, 'id_cuenta_principal') : cuentas[0];
    if (!cuentas.includes(principal))
      throw invalido('id_cuenta_principal', 'La cuenta principal tiene que ser una de las elegidas.');
    return {
      nombre,
      terminacion,
      cuentas,
      principal,
      dias_aviso: leerEntero(body?.dias_aviso ?? 3, 'dias_aviso', 1, 30),
      dias_ventana: leerEntero(body?.dias_ventana ?? 7, 'dias_ventana', 1, 31),
    };
  }

  private async vincular(manager: EntityManager, id: string, cuentas: string[], principal: string): Promise<void> {
    const [ajena] = (await manager.query(
      `SELECT b.nombre FROM contabilidad.cuenta_bancaria_libro l JOIN contabilidad.cuenta_bancaria b USING (id_cuenta_bancaria)
        WHERE l.id_cuenta = ANY ($2::bigint[]) AND l.id_cuenta_bancaria <> $1 LIMIT 1`,
      [id, cuentas],
    )) as Array<{ nombre: string }>;
    if (ajena) throw conflicto('CUENTA_DE_OTRO_BANCO', `Una de esas cuentas contables ya es de «${ajena.nombre}».`);
    await manager.query(
      `DELETE FROM contabilidad.cuenta_bancaria_libro WHERE id_cuenta_bancaria = $1 AND id_cuenta <> ALL ($2::bigint[])`,
      [id, cuentas],
    );
    await manager.query(
      `UPDATE contabilidad.cuenta_bancaria_libro SET principal = false WHERE id_cuenta_bancaria = $1 AND principal AND id_cuenta <> $2`,
      [id, principal],
    );
    await manager.query(
      `INSERT INTO contabilidad.cuenta_bancaria_libro (id_cuenta, id_cuenta_bancaria, principal)
       SELECT x, $1, false FROM unnest($2::bigint[]) x
        WHERE NOT EXISTS (SELECT 1 FROM contabilidad.cuenta_bancaria_libro l WHERE l.id_cuenta = x)`,
      [id, cuentas],
    );
    await manager.query(
      `UPDATE contabilidad.cuenta_bancaria_libro SET principal = true WHERE id_cuenta = $1 AND NOT principal`,
      [principal],
    );
  }

  private async detallar(manager: EntityManager, id: string) {
    const cuenta = await leerCuenta(manager, id);
    const [extra] = (await manager.query(
      `SELECT (SELECT MAX(hasta)::text FROM contabilidad.extracto_bancario WHERE id_cuenta_bancaria = $1 AND estado = 'VIGENTE') AS extracto_hasta,
              (SELECT COUNT(*)::int FROM contabilidad.movimiento_banco m WHERE m.id_cuenta_bancaria = $1 AND m.vigente AND NOT EXISTS (
                 SELECT 1 FROM contabilidad.conciliacion_item i WHERE i.id_movimiento_banco = m.id_movimiento_banco AND i.vigente)) AS banco_pendiente,
              (SELECT json_agg(json_build_object('id_cuenta', c.id_cuenta::text, 'codigo', c.codigo, 'nombre', c.nombre_cuenta, 'principal', l.principal) ORDER BY c.codigo)
                 FROM contabilidad.cuenta_bancaria_libro l JOIN contabilidad.cuenta c USING (id_cuenta) WHERE l.id_cuenta_bancaria = $1) AS cuentas,
              (SELECT ${CENTIMOS('saldo_libro')} FROM contabilidad.fn_conciliacion_resumen($1, $2)) AS saldo_libro`,
      [id, hoyLaPaz()],
    )) as Array<{
      extracto_hasta: string | null;
      banco_pendiente: number;
      cuentas: Fila[] | null;
      saldo_libro: number;
    }>;
    return {
      ...resumir(cuenta),
      cuentas: extra.cuentas ?? [],
      extracto_hasta: extra.extracto_hasta,
      banco_pendiente: extra.banco_pendiente,
      saldo_libro: aTexto(extra.saldo_libro),
    };
  }
}

export const resumir = ({ principal: _principal, formato, saldo_inicial, ...cuenta }: CuentaBancaria) => ({
  ...cuenta,
  saldo_inicial: aTextoONulo(saldo_inicial),
  formato_guardado: formato !== null,
});
