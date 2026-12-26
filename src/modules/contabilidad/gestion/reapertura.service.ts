import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { leerCierres } from './cierres.lectura';
import { ClaseAsiento, conflicto, exigirSolicitud, Fila, invalido, leerId, leerMotivo, Mes } from './gestion.comun';
import { GestionRepository } from './gestion.repository';
import { GestionesService } from './gestiones.service';

/** Deshace un cierre con asientos inversos. La base impide que lo haga quien cerró. */
@Injectable()
export class ReaperturaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly repositorio: GestionRepository,
    private readonly gestiones: GestionesService,
  ) {}

  async reabrir(idTexto: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const id = leerId(idTexto, 'id');
    const motivo = leerMotivo(body?.motivo);
    if (body.reabrir_mes !== undefined && typeof body.reabrir_mes !== 'boolean') {
      throw invalido('reabrir_mes', 'Indica si también se reabre el último mes.');
    }

    const data = await this.idempotencia.ejecutar('gestion.reabrir', solicitud, { id, body }, async (manager) => {
      await manager.query(`SET LOCAL lock_timeout = '10s'`);
      const gestion = await this.repositorio.obtener(manager, id, true);
      if (gestion.estado !== 'CERRADA')
        throw conflicto('GESTION_NO_CERRADA', `La gestión ${gestion.anio} no está cerrada.`);
      await this.repositorio.exigirAjustada(manager);
      const meses = await this.repositorio.meses(manager, gestion, true);
      const [cierre] = (await manager
        .query(
          `UPDATE contabilidad.cierre_gestion SET estado = 'REVERTIDO', reabierto_por = $2, reabierto_en = now(), motivo_reapertura = $3
          WHERE id_gestion = $1 AND estado = 'VIGENTE' RETURNING id_cierre::text AS id`,
          [id, usuario, motivo],
        )
        .then(([filas]) => filas)) as Array<{ id: string }>;

      await this.repositorio.iniciarMotor(manager, 'PAQUETE');
      const asientos = (await manager.query(
        `SELECT id_transaccion::text AS id, id_gestion::text AS gestion, clase FROM contabilidad.asiento_de_gestion
          WHERE id_cierre = $1 AND vigente ORDER BY id_transaccion DESC`,
        [cierre.id],
      )) as Array<{ id: string; gestion: string; clase: ClaseAsiento }>;
      for (const { id: original, gestion: idGestion, clase } of asientos) {
        const inverso = await this.repositorio.revertirAsiento(manager, original, motivo, usuario);
        await this.repositorio.retirar(manager, original);
        await this.repositorio.vincular(manager, {
          id: inverso,
          idGestion,
          clase,
          idCierre: cierre.id,
          vigente: false,
        });
      }
      await manager.query(`UPDATE contabilidad.gestion_contable SET estado = 'REABIERTA' WHERE id_gestion = $1`, [id]);
      await manager.query(
        `UPDATE contabilidad.gestion_control_marca SET hecho = false, por = $2, en = now() WHERE id_gestion = $1 AND hecho`,
        [id, usuario],
      );
      if (body.reabrir_mes !== false) await this.reabrirMes(manager, meses[meses.length - 1], motivo, usuario);
      await this.repositorio.asignarNumeros(manager);
      return { gestion: await this.gestiones.ver(manager, id), cierre: (await leerCierres(manager, id, cierre.id))[0] };
    });
    return { success: true, message: `Gestión ${data.gestion.codigo} reabierta. El cierre quedó revertido.`, data };
  }

  async listar(idTexto: string) {
    const gestion = await this.repositorio.obtener(this.dataSource.manager, leerId(idTexto, 'id'));
    const data = await leerCierres(this.dataSource.manager, gestion.id_gestion);
    return { success: true, message: 'Cierres de la gestión.', data };
  }

  private async reabrirMes(manager: EntityManager, mes: Mes, motivo: string, usuario: string): Promise<void> {
    await manager.query(
      `UPDATE contabilidad.periodo_contable
          SET estado = 'REABIERTO', motivo_reapertura = $2, fecha_reapertura = now(), id_usuario_reapertura = $3, fecha_modificacion = now(),
              id_usuario_modificacion = $3, version_registro = COALESCE(version_registro, 1) + 1
        WHERE id_periodo = $1`,
      [mes.id, motivo, usuario],
    );
  }
}
