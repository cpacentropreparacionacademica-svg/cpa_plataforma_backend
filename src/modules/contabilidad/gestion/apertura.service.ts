import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { toImporte } from '../reportes/reportes-query.util';
import { BalancesService } from './balances.service';
import {
  conflicto,
  exigirSolicitud,
  Fila,
  Gestion,
  invalido,
  leerId,
  leerLineas,
  leerMotivo,
  Linea,
  noCumple,
} from './gestion.comun';
import { GestionRepository, nombreDe } from './gestion.repository';

/** Balance con el que empieza el primer año, y ajustes del contador antes de cerrar. */
@Injectable()
export class AperturaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly repositorio: GestionRepository,
    private readonly balances: BalancesService,
  ) {}

  /** Lo registrado no se edita: el balance anterior se revierte y nace otro, en una sola transacción. */
  async corregir(idTexto: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const id = leerId(idTexto, 'id');
    const fecha = exigirFecha(body?.fecha, 'fecha');
    const motivo = leerMotivo(body?.motivo);
    const lineas = leerLineas(body?.lineas, true);
    const esperada =
      body.id_transaccion_actual == null ? null : leerId(body.id_transaccion_actual, 'id_transaccion_actual');

    const data = await this.idempotencia.ejecutar('gestion.apertura', solicitud, { id, body }, async (manager) => {
      const gestion = await this.repositorio.obtener(manager, id, true);
      if (!gestion.es_primera) {
        throw conflicto(
          'APERTURA_DEFINITIVA',
          'La apertura de esta gestión sale del cierre de la anterior y no se edita.',
        );
      }
      if (fecha < gestion.fecha_inicio || fecha > gestion.fecha_fin) {
        throw noCumple('fecha', 'La apertura tiene que caer dentro de la gestión.', 'FECHA_FUERA_DE_GESTION');
      }
      const actual = await this.repositorio.apertura(manager, id);
      if (String(actual?.id_transaccion ?? '') !== (esperada ?? '')) {
        throw conflicto('VERSION_DESACTUALIZADA', 'Otra persona cambió el balance de apertura. Revisa cómo quedó.');
      }
      await this.exigirSinCerrar(manager, gestion, [fecha, String(actual?.fecha ?? fecha)].sort()[0]);
      await this.exigirCuentas(manager, lineas, true);

      await this.repositorio.iniciarMotor(manager, 'APERTURA');
      if (actual) {
        const anterior = String(actual.id_transaccion);
        const inverso = await this.repositorio.revertirAsiento(manager, anterior, motivo, usuario);
        await this.repositorio.retirar(manager, anterior);
        await this.repositorio.vincular(manager, {
          id: inverso,
          idGestion: id,
          clase: 'APERTURA_INICIAL',
          vigente: false,
        });
      }
      const nuevo = await this.repositorio.insertarAsiento(
        manager,
        {
          fecha,
          subTipo: 'BALANCE_APERTURA',
          glosa: `Balance de apertura de la gestión ${gestion.anio}: ${motivo}`,
          usuario,
        },
        lineas,
      );
      await this.repositorio.vincular(manager, { id: nuevo, idGestion: id, clase: 'APERTURA_INICIAL' });
      // La confirmación de los saldos era sobre el balance anterior.
      await manager.query(
        `UPDATE contabilidad.gestion_control_marca SET hecho = false, por = $2, en = now()
          WHERE id_gestion = $1 AND codigo = 'SALDOS_APERTURA' AND hecho`,
        [id, usuario],
      );
      await this.repositorio.asignarNumeros(manager);
      return this.balances.verApertura(manager, gestion);
    });
    return { success: true, message: 'Balance de apertura registrado.', data };
  }

  async listarAjustes(idTexto: string) {
    const gestion = await this.repositorio.obtener(this.dataSource.manager, leerId(idTexto, 'id'));
    const ajustes = await this.ajustes(this.dataSource.manager, gestion.id_gestion);
    const vigentes = ajustes.filter((ajuste) => !ajuste.anulado);
    const total = toImporte(
      vigentes.reduce((suma, ajuste) => suma + Math.round(Number(ajuste.importe) * 100), 0) / 100,
    );
    return {
      success: true,
      message: 'Ajustes de la gestión.',
      data: { total_debe: total, total_haber: total, ajustes },
    };
  }

  async ajustar(idTexto: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const id = leerId(idTexto, 'id');
    const glosa = leerMotivo(body?.glosa, 'glosa', 300);
    const lineas = leerLineas(body?.lineas, false);
    const pedida = body.fecha == null || body.fecha === '' ? null : exigirFecha(body.fecha, 'fecha');

    const data = await this.idempotencia.ejecutar('gestion.ajuste', solicitud, { id, body }, async (manager) => {
      const gestion = await this.repositorio.obtener(manager, id, true);
      if (gestion.estado === 'CERRADA')
        throw conflicto('GESTION_CERRADA', 'La gestión está cerrada y no admite ajustes.');
      const fecha = pedida ?? gestion.fecha_fin;
      if (fecha < gestion.fecha_inicio || fecha > gestion.fecha_fin) {
        throw noCumple('fecha', 'El ajuste tiene que caer dentro de la gestión.', 'FECHA_FUERA_DE_GESTION');
      }
      await this.exigirCuentas(manager, lineas, false);
      const nuevo = await this.repositorio.insertarAsiento(
        manager,
        { fecha, subTipo: 'AJUSTE_GESTION', glosa, usuario },
        lineas,
      );
      await this.repositorio.vincular(manager, { id: nuevo, idGestion: id, clase: 'AJUSTE' });
      await this.repositorio.asignarNumeros(manager);
      return (await this.ajustes(manager, id, nuevo))[0];
    });
    return { success: true, message: 'Ajuste registrado.', data };
  }

  private async ajustes(
    manager: EntityManager,
    idGestion: string,
    idTransaccion: string | null = null,
  ): Promise<Fila[]> {
    const filas = (await manager.query(
      `SELECT t.id_transaccion::text, n.numero, t.fecha_transaccion::text AS fecha, t.glosa, ${nombreDe('p')} AS por,
              (SELECT SUM(m.debe) FROM contabilidad.transaccion_movimiento_cuenta m WHERE m.id_transaccion = t.id_transaccion) AS importe,
              EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = t.id_transaccion) AS anulado
         FROM contabilidad.asiento_de_gestion a
         JOIN contabilidad.transaccion t USING (id_transaccion)
         LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
         LEFT JOIN persona.persona p ON p.id_persona = t.id_usuario_creador
        WHERE a.id_gestion = $1 AND a.clase = 'AJUSTE' AND ($2::bigint IS NULL OR a.id_transaccion = $2)
        ORDER BY t.fecha_transaccion, t.id_transaccion`,
      [idGestion, idTransaccion],
    )) as Fila[];
    return filas.map((fila) => ({ ...fila, importe: toImporte(fila.importe) }));
  }

  private async exigirSinCerrar(manager: EntityManager, gestion: Gestion, desde: string): Promise<void> {
    // Los meses se bloquean en orden: nadie los cierra mientras se corrige el balance.
    const meses = (await manager.query(
      `SELECT codigo, estado FROM contabilidad.periodo_contable
        WHERE fecha_fin >= $1 AND fecha_inicio <= $2 ORDER BY fecha_inicio FOR SHARE`,
      [desde, gestion.fecha_fin],
    )) as Array<{ codigo: string; estado: string }>;
    const cerrado = meses.find((mes) => ['CERRADO', 'EN_CIERRE'].includes(mes.estado));
    if (!cerrado) return;
    throw conflicto(
      'APERTURA_DEFINITIVA',
      `El mes ${cerrado.codigo} ya está cerrado y se calculó con este balance. Registra la diferencia como ajuste.`,
    );
  }

  private async exigirCuentas(manager: EntityManager, lineas: Linea[], soloBalance: boolean): Promise<void> {
    const cuentas = (await manager.query(
      `SELECT c.id_cuenta::text AS id, c.codigo, g.tipo::text AS tipo
         FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta) WHERE c.id_cuenta = ANY ($1::bigint[])`,
      [lineas.map((linea) => linea.id_cuenta)],
    )) as Array<{ id: string; codigo: string; tipo: string }>;
    const porId = new Map(cuentas.map((cuenta) => [cuenta.id, cuenta]));
    lineas.forEach((linea, index) => {
      const cuenta = porId.get(linea.id_cuenta);
      if (!cuenta)
        throw invalido('id_cuenta', `Fila ${index + 1}: esa cuenta no existe.`, 'REFERENCIA_INEXISTENTE', index);
      if (soloBalance && cuenta.tipo !== 'BALANCE') {
        throw noCumple(
          'id_cuenta',
          `Fila ${index + 1}: la cuenta ${cuenta.codigo} es de ingresos o gastos. Un balance solo lleva activo, pasivo y patrimonio.`,
          'CUENTA_NO_ADMITIDA',
          index,
        );
      }
    });
  }
}
