import { Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { conflicto, exigirSolicitud, Fila, leerId, leerMotivo, noCumple } from '../gestion/gestion.comun';
import { nombreDe } from '../gestion/gestion.repository';
import {
  aTexto,
  aTextoONulo,
  CENTIMOS,
  CuentaBancaria,
  finDeMes,
  leerBs,
  leerCuenta,
  leerMes,
} from './conciliacion.comun';

const EN_PANTALLA = 1000;

interface Cuadre {
  saldo_banco: number | null;
  en_transito: number;
  partidas_libro: number;
  sin_registrar: number;
  partidas_banco: number;
  saldo_libro: number;
  diferencia_inicial: number | null;
}
interface Impedimento {
  codigo: string;
  mensaje: string;
}

/** El cuadre de un mes: saldo del banco, más lo que está en tránsito, menos lo que falta registrar, igual al libro. */
@Injectable()
export class CierreBancarioService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
  ) {}

  /** Meses desde el primer extracto, con su cierre vigente. */
  async meses(idCuenta: string) {
    const cuenta = await leerCuenta(this.dataSource.manager, idCuenta);
    const filas = (await this.dataSource.query(
      `SELECT to_char(m, 'YYYY-MM') AS mes, c.id_cierre::text, c.numero, COALESCE(c.estado, 'PENDIENTE') AS estado, c.saldo_banco::text,
              c.en_transito::text, c.sin_registrar::text, c.saldo_libro::text, c.saldo_escrito, c.motivo_pendientes, c.cerrado_en,
              ${nombreDe('p')} AS cerrado_por,
              c.saldo_libro IS DISTINCT FROM CASE WHEN c.id_cierre IS NOT NULL THEN (
                SELECT r.saldo_libro FROM contabilidad.fn_conciliacion_resumen($1, c.hasta) r) END AS libro_cambio,
              (SELECT COALESCE(json_agg(json_build_object('numero', x.numero, 'reabierto_en', x.reabierto_en, 'motivo', x.motivo_reapertura,
                        'reabierto_por', ${nombreDe('q')}) ORDER BY x.id_cierre), '[]')
                 FROM contabilidad.conciliacion_cierre x JOIN persona.persona q ON q.id_persona = x.reabierto_por
                WHERE x.id_cuenta_bancaria = $1 AND x.mes = m::date AND x.estado = 'REABIERTA') AS reaperturas
         FROM generate_series(date_trunc('month', $2::date)::timestamp, $3::timestamp, interval '1 month') m
         LEFT JOIN contabilidad.conciliacion_cierre c ON c.id_cuenta_bancaria = $1 AND c.mes = m::date AND c.estado = 'CERRADA'
         LEFT JOIN persona.persona p ON p.id_persona = c.cerrado_por
        ORDER BY m DESC`,
      [cuenta.id, cuenta.desde, hoyLaPaz()],
    )) as Fila[];
    return { success: true, data: filas };
  }

  async resumen(idCuenta: string, valorMes: unknown) {
    const { manager } = this.dataSource;
    const cuenta = await leerCuenta(manager, idCuenta);
    const mes = leerMes(valorMes);
    const { cuadre, declarado, impedimentos, pendientes, huella } = await this.revisar(manager, cuenta, mes);
    return {
      success: true,
      data: {
        mes: mes.slice(0, 7),
        hasta: finDeMes(mes),
        saldo_banco: aTextoONulo(cuadre.saldo_banco),
        saldo_segun_extracto: aTextoONulo(declarado),
        en_transito: aTexto(cuadre.en_transito),
        sin_registrar: aTexto(cuadre.sin_registrar),
        saldo_libro: aTexto(cuadre.saldo_libro),
        diferencia_inicial: aTextoONulo(cuadre.diferencia_inicial),
        partidas_en_transito: { cantidad: cuadre.partidas_libro, filas: pendientes.libro },
        partidas_sin_registrar: { cantidad: cuadre.partidas_banco, filas: pendientes.banco },
        // Sin saldo en el extracto, quien cierra escribe el que ve en el banco.
        pide_saldo: declarado === null,
        pide_motivo: cuadre.partidas_banco > 0,
        se_puede_cerrar: impedimentos.length === 0,
        impedimentos,
        huella,
      },
    };
  }

  async cerrar(idCuenta: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const mes = leerMes(body?.mes);
    const huella = String(body?.huella ?? '');
    const motivo = body?.motivo_pendientes ? leerMotivo(body.motivo_pendientes, 'motivo_pendientes') : null;
    const escrito =
      body?.saldo_banco === undefined || body.saldo_banco === null ? null : leerBs(body.saldo_banco, 'saldo_banco');
    const contenido = { idCuenta, mes, huella, motivo, escrito };
    return this.idempotencia.ejecutar('conciliacion.cerrar', solicitud, contenido, async (manager) => {
      const cuenta = await leerCuenta(manager, idCuenta, true);
      // Un asiento que se confirma mientras se cierra cambiaría el cuadre: se espera a que termine.
      await manager.query(`LOCK TABLE contabilidad.transaccion_movimiento_cuenta IN SHARE MODE`);
      const revision = await this.revisar(manager, cuenta, mes);
      const { cuadre, declarado, impedimentos } = revision;
      if (impedimentos.length) throw conflicto(impedimentos[0].codigo, impedimentos[0].mensaje);
      if (revision.huella !== huella) {
        throw conflicto(
          'RESUMEN_DESACTUALIZADO',
          'Los movimientos del mes cambiaron desde que lo revisaste. Vuelve a cargarlo.',
        );
      }
      if (cuadre.partidas_banco > 0 && !motivo) {
        throw noCumple(
          'motivo_pendientes',
          'Hay movimientos del banco sin registrar: regístralos o explica por qué quedan pendientes.',
          'FALTA_MOTIVO',
        );
      }
      if (declarado === null) this.exigirSaldo(escrito, cuadre.saldo_banco as number);
      const [cierre] = (await manager.query(
        `INSERT INTO contabilidad.conciliacion_cierre (numero, id_cuenta_bancaria, mes, saldo_banco, en_transito, sin_registrar, saldo_libro,
                saldo_escrito, partidas, motivo_pendientes, cerrado_por)
         VALUES (infraestructura.fn_siguiente_numero('CB', $2::date), $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
         RETURNING id_cierre::text, numero, to_char(mes, 'YYYY-MM') AS mes, estado`,
        [
          cuenta.id,
          mes,
          aTexto(cuadre.saldo_banco as number),
          aTexto(cuadre.en_transito),
          aTexto(cuadre.sin_registrar),
          aTexto(cuadre.saldo_libro),
          declarado === null,
          JSON.stringify(await this.partidas(manager, cuenta.id, finDeMes(mes))),
          motivo,
          usuario,
        ],
      )) as Fila[];
      return { success: true, message: `Mes conciliado: ${cierre.numero}.`, data: cierre };
    });
  }

  async reabrir(idCierre: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const id = leerId(idCierre, 'id_cierre');
    const motivo = leerMotivo(body?.motivo);
    return this.idempotencia.ejecutar('conciliacion.reabrir', solicitud, { id, motivo }, async (manager) => {
      const [previo] = (await manager.query(
        `SELECT id_cuenta_bancaria::text AS cuenta, cerrado_por::text FROM contabilidad.conciliacion_cierre WHERE id_cierre = $1`,
        [id],
      )) as Array<{ cuenta: string; cerrado_por: string }>;
      if (!previo) throw new NotFoundException('No existe esa conciliación.');
      await manager.query(`SELECT contabilidad.fn_conciliacion_turno($1)`, [previo.cuenta]);
      const [[cierre]] = (await manager.query(
        `UPDATE contabilidad.conciliacion_cierre SET estado = 'REABIERTA', reabierto_por = $2, reabierto_en = now(), motivo_reapertura = $3
          WHERE id_cierre = $1 AND estado = 'CERRADA' RETURNING id_cierre::text, numero, to_char(mes, 'YYYY-MM') AS mes, estado`,
        [id, usuario, motivo],
      )) as [Fila[], number];
      if (!cierre) throw conflicto('YA_REABIERTA', 'Esa conciliación ya estaba reabierta.');
      return { success: true, message: `Conciliación ${cierre.numero} reabierta.`, data: cierre };
    });
  }

  private exigirSaldo(escrito: number | null, calculado: number): void {
    if (escrito === null) {
      throw noCumple(
        'saldo_banco',
        'El extracto no trae saldo: escribe el que muestra el banco al final del mes.',
        'FALTA_SALDO',
      );
    }
    if (escrito !== calculado) {
      throw noCumple(
        'saldo_banco',
        `Con los movimientos subidos el saldo es Bs ${aTexto(calculado)}: hay una diferencia de Bs ${aTexto(escrito - calculado)}. Puede faltar un movimiento.`,
        'SALDO_NO_COINCIDE',
      );
    }
  }

  private async revisar(manager: EntityManager, cuenta: CuentaBancaria, mes: string) {
    const hasta = finDeMes(mes);
    const [cuadre] = (await manager.query(
      `SELECT ${CENTIMOS('saldo_banco')} AS saldo_banco, ${CENTIMOS('en_transito')} AS en_transito, partidas_libro,
              ${CENTIMOS('sin_registrar')} AS sin_registrar, partidas_banco, ${CENTIMOS('saldo_libro')} AS saldo_libro,
              ${CENTIMOS('diferencia_inicial')} AS diferencia_inicial FROM contabilidad.fn_conciliacion_resumen($1, $2)`,
      [cuenta.id, hasta],
    )) as Cuadre[];
    // El último día con saldo: alguno de sus movimientos tiene que terminar en el saldo calculado.
    const saldos = (await manager.query(
      `SELECT ${CENTIMOS('saldo')} AS saldo FROM contabilidad.movimiento_banco WHERE id_cuenta_bancaria = $1 AND vigente AND saldo IS NOT NULL
          AND fecha = (SELECT MAX(fecha) FROM contabilidad.movimiento_banco WHERE id_cuenta_bancaria = $1 AND vigente AND fecha <= $2)
        ORDER BY id_movimiento_banco DESC`,
      [cuenta.id, hasta],
    )) as Array<{ saldo: number }>;
    const coincide = saldos.some(({ saldo }) => saldo === cuadre.saldo_banco);
    const declarado = coincide ? cuadre.saldo_banco : (saldos[0]?.saldo ?? null);
    const pendientes = await this.partidas(manager, cuenta.id, hasta, EN_PANTALLA);
    const huella = createHash('sha256')
      .update(JSON.stringify([cuenta.id, mes, cuadre, declarado, pendientes]))
      .digest('hex');
    return {
      cuadre,
      declarado,
      pendientes,
      huella,
      impedimentos: await this.impedimentos(manager, cuenta, mes, cuadre, declarado),
    };
  }

  private async impedimentos(
    manager: EntityManager,
    cuenta: CuentaBancaria,
    mes: string,
    cuadre: Cuadre,
    declarado: number | null,
  ) {
    const lista: Impedimento[] = [];
    const hasta = finDeMes(mes);
    if (cuenta.desde === null)
      return [{ codigo: 'SIN_EXTRACTO', mensaje: 'Todavía no se subió ningún extracto de esta cuenta.' }];
    if (hasta < cuenta.desde) return [{ codigo: 'MES_ANTERIOR', mensaje: 'Ese mes es anterior al primer extracto.' }];
    if (cuenta.conciliado_hasta && hasta <= cuenta.conciliado_hasta) {
      return [{ codigo: 'MES_YA_CONCILIADO', mensaje: 'Ese mes ya está conciliado.' }];
    }
    if (hasta >= hoyLaPaz()) lista.push({ codigo: 'MES_SIN_TERMINAR', mensaje: 'El mes todavía no terminó.' });
    const hueco = await this.primerHueco(manager, cuenta, mes, hasta);
    if (hueco)
      lista.push({
        codigo: 'FALTA_EXTRACTO',
        mensaje: `Falta el extracto del banco desde el ${hueco.split('-').reverse().join('/')}.`,
      });
    if (declarado !== null && declarado !== cuadre.saldo_banco) {
      lista.push({
        codigo: 'SALDO_NO_COINCIDE',
        mensaje: `El extracto termina con Bs ${aTexto(declarado)} y los movimientos suman Bs ${aTexto(cuadre.saldo_banco ?? 0)}: falta o sobra algún movimiento.`,
      });
    }
    if (cuadre.diferencia_inicial) {
      lista.push({
        codigo: 'DIFERENCIA_INICIAL',
        mensaje: `Al empezar, el libro y el banco difieren en Bs ${aTexto(cuadre.diferencia_inicial)}. Marca lo que estaba en tránsito o registra un ajuste.`,
      });
    }
    return lista;
  }

  /** Primer día del mes sin extracto vigente. */
  private async primerHueco(
    manager: EntityManager,
    cuenta: CuentaBancaria,
    mes: string,
    hasta: string,
  ): Promise<string | null> {
    const [fila] = (await manager.query(
      `SELECT d::date::text AS dia FROM generate_series(GREATEST($2::date, $3::date)::timestamp, $4::timestamp, interval '1 day') d
        WHERE NOT EXISTS (SELECT 1 FROM contabilidad.extracto_bancario e WHERE e.id_cuenta_bancaria = $1 AND e.estado = 'VIGENTE'
                             AND d::date BETWEEN e.desde AND e.hasta) ORDER BY d LIMIT 1`,
      [cuenta.id, mes, cuenta.desde, hasta],
    )) as Array<{ dia: string }>;
    return fila?.dia ?? null;
  }

  /** Lo que ese día no estaba en los dos lados. Sin límite se guarda en el cierre, solo con identificadores. */
  private async partidas(manager: EntityManager, idCuenta: string, hasta: string, limite?: number) {
    const texto = limite ? ', m.referencia, m.detalle' : '';
    const banco = (await manager.query(
      `SELECT m.id_movimiento_banco::text AS id, m.fecha::text, m.importe::text${texto} FROM contabilidad.movimiento_banco m
         LEFT JOIN contabilidad.conciliacion_item i ON i.id_movimiento_banco = m.id_movimiento_banco AND i.vigente
         LEFT JOIN contabilidad.conciliacion_grupo g ON g.id_grupo = i.id_grupo
        WHERE m.id_cuenta_bancaria = $1 AND m.vigente AND m.fecha <= $2 AND (g.id_grupo IS NULL OR g.hasta > $2)
        ORDER BY m.fecha, m.id_movimiento_banco LIMIT $3`,
      [idCuenta, hasta, limite ?? null],
    )) as Fila[];
    const libro = (await manager.query(
      `SELECT v.id_movimiento::text AS id, v.id_transaccion::text, v.fecha::text, v.importe::text${limite ? ', v.glosa' : ''} FROM contabilidad.v_libro_banco v
         LEFT JOIN contabilidad.conciliacion_grupo g ON g.id_grupo = v.id_grupo
        WHERE v.id_cuenta_bancaria = $1 AND v.fecha <= $2 AND (NOT v.anterior OR v.inicial_pendiente) AND (g.id_grupo IS NULL OR g.hasta > $2)
        ORDER BY v.fecha, v.id_movimiento LIMIT $3`,
      [idCuenta, hasta, limite ?? null],
    )) as Fila[];
    return { banco, libro };
  }
}
