import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { BalancesService } from './balances.service';
import { Calculo, CalculoCierreService } from './calculo-cierre.service';
import { leerCierres } from './cierres.lectura';
import { Control, ControlService, Punto } from './control.service';
import {
  ASIENTOS_DE_CIERRE,
  conflicto,
  exigirSolicitud,
  Fila,
  Gestion,
  invalido,
  leerId,
  leerMotivo,
  Mes,
  yaCerrada,
} from './gestion.comun';
import { GestionRepository } from './gestion.repository';

/** El cierre es un paquete de asientos: entra completo o no entra. */
@Injectable()
export class CierreService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly repositorio: GestionRepository,
    private readonly calculos: CalculoCierreService,
    private readonly control: ControlService,
    private readonly balances: BalancesService,
  ) {}

  async cerrar(idTexto: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const id = leerId(idTexto, 'id');
    if (typeof body?.huella !== 'string' || !/^[0-9a-f]{64}$/.test(body.huella)) {
      throw invalido('huella', 'Primero revisa la vista previa del cierre.', 'DATO_OBLIGATORIO');
    }
    const { huella } = body;
    const aceptadas = this.leerAceptadas(body.aceptadas);

    const data = await this.idempotencia.ejecutar('gestion.cerrar', solicitud, { id, body }, async (manager) => {
      // Si alguien deja un asiento a medias, el cierre avisa en vez de quedarse esperando.
      await manager.query(`SET LOCAL lock_timeout = '10s'`);
      const gestion = await this.repositorio.obtener(manager, id, true);
      if (gestion.estado === 'CERRADA') throw yaCerrada(gestion);
      await this.repositorio.exigirAjustada(manager);
      await this.repositorio.completarMeses(manager, gestion, usuario);
      const meses = await this.repositorio.meses(manager, gestion, true);
      const ultimo = meses[meses.length - 1];
      if (
        meses.slice(0, -1).every((mes) => mes.estado === 'CERRADO') &&
        !['CERRADO', 'EN_CIERRE'].includes(ultimo.estado)
      ) {
        // Desde aquí nadie registra en el último mes: espera a quien está en eso y detiene a los demás.
        await manager.query(`UPDATE contabilidad.periodo_contable SET estado = 'EN_CIERRE' WHERE id_periodo = $1`, [
          ultimo.id,
        ]);
      }
      // Ni antes de la primera gestión, ni una clase que quedaría abierta: todo lo que sigue ya no cambia.
      await manager.query(`SELECT pg_advisory_xact_lock(3704, 1)`);
      const control = await this.control.revisar(manager, gestion);
      this.exigirControl(control, aceptadas);
      const calculo = await this.calculos.calcular(manager, gestion);
      if (!calculo || calculo.huella !== huella) {
        throw conflicto(
          'VISTA_PREVIA_DESACTUALIZADA',
          'Se registró algo después de la vista previa. Revísala de nuevo antes de cerrar.',
          {
            huella: calculo?.huella ?? null,
          },
        );
      }
      if (ultimo.estado !== 'CERRADO') await this.cerrarMes(manager, ultimo, aceptadas, usuario);
      const idCierre = await this.registrar(manager, gestion, calculo, control, aceptadas, usuario);
      return (await leerCierres(manager, id, idCierre))[0];
    });
    return { success: true, message: `Gestión cerrada con el documento ${data.numero}.`, data };
  }

  private async registrar(
    manager: EntityManager,
    gestion: Gestion,
    calculo: Calculo,
    control: Control,
    aceptadas: Map<string, string>,
    usuario: string,
  ): Promise<string> {
    const { ingresos, gastos } = await this.balances.resultados(manager, gestion);
    const siguiente = await this.calculos.siguiente(manager, gestion);
    const destino =
      siguiente.id ??
      (await this.repositorio.crear(manager, siguiente.fecha_inicio, siguiente.fecha_fin, usuario)).id_gestion;
    const pendientes = control.puntos.filter((punto) => punto.estado === 'PENDIENTE').map((punto) => punto.codigo);
    const [{ id }] = (await manager.query(
      `INSERT INTO contabilidad.cierre_gestion (numero, id_gestion, ingresos, gastos, trasladado, huella, aceptadas, control, cerrado_por)
       VALUES (infraestructura.fn_siguiente_numero('CG', make_date($2, 1, 1)), $1, $3, $4, $5, $6, $7, $8, $9) RETURNING id_cierre::text AS id`,
      [
        gestion.id_gestion,
        gestion.anio,
        ingresos,
        gastos,
        calculo.trasladado,
        calculo.huella,
        JSON.stringify(pendientes.map((codigo) => ({ codigo, motivo: aceptadas.get(codigo) }))),
        JSON.stringify(control.puntos),
        usuario,
      ],
    )) as Array<{ id: string }>;

    await this.repositorio.iniciarMotor(manager, 'PAQUETE');
    for (const { clase, fecha, lineas } of calculo.asientos) {
      const { subTipo, glosa } = ASIENTOS_DE_CIERRE[clase];
      const asiento = await this.repositorio.insertarAsiento(
        manager,
        { fecha, subTipo, glosa: glosa(gestion.anio), usuario },
        lineas,
      );
      const idGestion = fecha > gestion.fecha_fin ? destino : gestion.id_gestion;
      await this.repositorio.vincular(manager, { id: asiento, idGestion, clase, idCierre: id });
    }
    await manager.query(`UPDATE contabilidad.gestion_contable SET estado = 'CERRADA' WHERE id_gestion = $1`, [
      gestion.id_gestion,
    ]);
    await this.repositorio.asignarNumeros(manager);
    return id;
  }

  private exigirControl(control: Control, aceptadas: Map<string, string>): void {
    const pendientes = control.puntos.filter(
      (punto: Punto) => punto.estado === 'PENDIENTE' && (punto.nivel === 'BLOQUEA' || !aceptadas.has(punto.codigo)),
    );
    if (!pendientes.length) return;
    const bloquean = pendientes.some((punto) => punto.nivel === 'BLOQUEA');
    throw conflicto(
      'CONTROL_PENDIENTE',
      bloquean
        ? 'Todavía hay puntos de la lista de control que impiden cerrar.'
        : 'Hay advertencias sin aceptar. Resuélvelas o escribe por qué se cierra así.',
      { puntos: pendientes },
    );
  }

  private async cerrarMes(
    manager: EntityManager,
    mes: Mes,
    aceptadas: Map<string, string>,
    usuario: string,
  ): Promise<void> {
    const [{ existe }] = (await manager.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'contabilidad'
                         AND table_name = 'periodo_contable' AND column_name = 'motivo_pendientes') AS existe`,
    )) as Array<{ existe: boolean }>;
    const motivo = aceptadas.get('COBROS_POR_CONFIRMAR')?.slice(0, 200) ?? null;
    await manager.query(
      `UPDATE contabilidad.periodo_contable
          SET estado = 'CERRADO', fecha_cierre = now(), id_usuario_cierre = $2, fecha_modificacion = now(), id_usuario_modificacion = $2,
              version_registro = COALESCE(version_registro, 1) + 1 ${existe ? ', motivo_pendientes = $3' : ''}
        WHERE id_periodo = $1`,
      existe ? [mes.id, usuario, motivo] : [mes.id, usuario],
    );
  }

  private leerAceptadas(valor: unknown): Map<string, string> {
    if (valor === undefined || valor === null) return new Map();
    if (!Array.isArray(valor) || valor.length > 50)
      throw invalido('aceptadas', 'Las advertencias aceptadas no tienen un formato válido.');
    return new Map(
      valor.map((fila: Fila | null) => [String(fila?.codigo ?? ''), leerMotivo(fila?.motivo, 'aceptadas')]),
    );
  }
}
