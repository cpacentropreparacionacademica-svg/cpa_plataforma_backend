import { Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../../common/idempotencia/idempotencia.service';
import { hoyLaPaz } from '../../../../common/utils/fecha-negocio.util';
import { conflicto, exigirSolicitud, Fila, invalido, leerId, leerMotivo } from '../../gestion/gestion.comun';
import { leerAparte } from '../aparte';
import { aTexto, aTextoONulo, CuentaBancaria, leerBs, leerCuenta } from '../conciliacion.comun';
import { ExtractosRepository } from './extractos.repository';
import { decidir, leerRango } from './decision';
import { ExtractoLeido } from './leer';
import { contarEstados, huellaDePrevia } from './previa';
import { Comparado, compararConGuardados } from './repetidos';

const FILAS_EN_PANTALLA = 200;
const REVISAR_EN_PANTALLA = 1000;

interface Leido extends ExtractoLeido {
  cuenta: CuentaBancaria;
  huellaArchivo: string;
}

/** Subir un extracto: se lee, se muestra y solo se guarda lo que la persona vio. */
@Injectable()
export class ExtractosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly repository: ExtractosRepository,
  ) {}

  async listar(idCuenta: string) {
    const cuenta = await leerCuenta(this.dataSource.manager, idCuenta);
    return { success: true, data: await this.repository.listar(this.dataSource.manager, cuenta.id) };
  }

  /** No guarda nada. */
  async previa(idCuenta: string, archivos: Express.Multer.File[] | undefined, body: Fila) {
    const { manager } = this.dataSource;
    const leido = await this.leer(await leerCuenta(manager, idCuenta), this.archivo(archivos), this.datos(body));
    const { lectura, formato, cuenta } = leido;
    const { filas } = await this.comparar(manager, leido);
    const mostrar = (fila: Comparado) => ({
      fila: fila.fila,
      fecha: fila.fecha,
      importe: aTexto(fila.importe),
      referencia: fila.referencia,
      detalle: fila.detalle,
      saldo: aTextoONulo(fila.saldo),
      estado: fila.estado,
      motivo: fila.motivo,
    });
    return {
      success: true,
      data: {
        huella: huellaDePrevia(leido.huellaArchivo, formato, filas, lectura.errores),
        tipo: leido.tipo,
        formato,
        origen_formato: leido.origen,
        columnas: leido.columnas,
        comprobado_con_saldo: leido.comprobado,
        dudas: leido.dudas,
        ya_subido: await this.repository.repetido(manager, cuenta.id, leido.huellaArchivo),
        resumen: {
          ...contarEstados(filas, lectura),
          desde: lectura.desde,
          hasta: lectura.hasta,
          saldo_inicial: aTextoONulo(lectura.saldo_inicial),
          saldo_final: aTextoONulo(lectura.saldo_final),
          falta_saldo_inicial: cuenta.saldo_inicial === null && lectura.saldo_inicial === null,
        },
        saltos: lectura.saltos
          .slice(0, 100)
          .map((s) => ({ fila: s.fila, esperado: aTexto(s.esperado), encontrado: aTexto(s.encontrado) })),
        errores: lectura.errores.slice(0, REVISAR_EN_PANTALLA),
        dudosas: filas
          .filter(({ estado }) => estado === 'DUDOSO')
          .slice(0, REVISAR_EN_PANTALLA)
          .map(mostrar),
        filas: filas.slice(0, FILAS_EN_PANTALLA).map(mostrar),
      },
    };
  }

  async guardar(
    idCuenta: string,
    archivos: Express.Multer.File[] | undefined,
    body: Fila,
    solicitud: SolicitudIdempotente,
  ) {
    const usuario = exigirSolicitud(solicitud);
    const contenido = this.archivo(archivos);
    const datos = this.datos(body);
    const id = leerId(idCuenta, 'id_cuenta_bancaria');
    const huellaArchivo = createHash('sha256').update(contenido).digest('hex');
    const respuesta = await this.idempotencia.ejecutar(
      'conciliacion.extracto',
      solicitud,
      { id, huellaArchivo, datos },
      async (manager) => {
        const leido = await this.leer(await leerCuenta(manager, id, true), contenido, datos);
        const { filas, guardados } = await this.comparar(manager, leido);
        if (datos.huella !== huellaDePrevia(huellaArchivo, leido.formato, filas, leido.lectura.errores)) {
          throw conflicto(
            'VISTA_PREVIA_DESACTUALIZADA',
            'Lo que se iba a guardar cambió desde que lo revisaste. Revísalo otra vez.',
          );
        }
        const elegidas = decidir(leido.lectura, filas, datos);
        const { desde, hasta } = leerRango(leido.lectura, datos);
        const guardar = elegidas.guardar.sort((a, b) => a.fecha.localeCompare(b.fecha));
        await this.fijarPartida(manager, leido, guardar, desde, datos);
        const extracto = await this.repository.insertar(
          manager,
          {
            idCuenta: id,
            huellaArchivo,
            desde,
            hasta,
            lectura: leido.lectura,
            nuevas: guardar,
            repetidas: elegidas.repetidas,
            descartadas: elegidas.descartadas,
            usuario,
          },
          guardados,
        );
        const mensaje =
          guardar.length === 1 ? 'Se guardó 1 movimiento nuevo.' : `Se guardaron ${guardar.length} movimientos nuevos.`;
        return {
          success: true,
          message: mensaje,
          data: { ...extracto, nuevas: guardar.length, repetidas: elegidas.repetidas },
        };
      },
    );
    // Aparte y sin exigirlo: el extracto ya está guardado, y esto solo hace más rápido lo que sigue.
    await this.dataSource.query(`SELECT contabilidad.fn_conciliacion_estadisticas()`).catch(() => undefined);
    return respuesta;
  }

  async anular(idExtracto: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const id = leerId(idExtracto, 'id_extracto');
    const motivo = leerMotivo(body?.motivo);
    return this.idempotencia.ejecutar('conciliacion.extracto.anular', solicitud, { id, motivo }, async (manager) => {
      const [previo] = (await manager.query(
        `SELECT id_cuenta_bancaria::text AS cuenta FROM contabilidad.extracto_bancario WHERE id_extracto = $1`,
        [id],
      )) as Array<{ cuenta: string }>;
      if (!previo) throw new NotFoundException('No existe ese extracto.');
      const cuenta = await leerCuenta(manager, previo.cuenta, true);
      const [estado] = (await manager.query(
        `SELECT e.estado, (SELECT o.numero FROM contabilidad.extracto_bancario o WHERE o.id_cuenta_bancaria = e.id_cuenta_bancaria
                  AND o.estado = 'VIGENTE' AND o.id_extracto > e.id_extracto AND o.desde <= e.hasta AND o.hasta >= e.desde
                ORDER BY o.id_extracto DESC LIMIT 1) AS posterior
           FROM contabilidad.extracto_bancario e WHERE e.id_extracto = $1`,
        [id],
      )) as Array<{ estado: string; posterior: string | null }>;
      if (estado.estado !== 'VIGENTE') throw conflicto('YA_ANULADO', 'Ese extracto ya está anulado.');
      if (estado.posterior) {
        throw conflicto(
          'EXTRACTO_EN_USO',
          `El extracto ${estado.posterior} se subió después y comparte fechas con este. Anula primero ese.`,
        );
      }
      await manager.query(`UPDATE contabilidad.movimiento_banco SET vigente = false WHERE id_extracto = $1`, [id]);
      const [[extracto]] = (await manager.query(
        `UPDATE contabilidad.extracto_bancario SET estado = 'ANULADO', anulado_por = $2, anulado_en = now(), motivo_anulacion = $3
          WHERE id_extracto = $1 RETURNING id_extracto::text, numero, estado`,
        [id, usuario, motivo],
      )) as [Fila[], number];
      await this.devolverPartida(manager, cuenta, id);
      return { success: true, message: `Extracto ${extracto.numero} anulado.`, data: extracto };
    });
  }

  private archivo(archivos: Express.Multer.File[] | undefined): Buffer {
    const archivo = archivos?.[0];
    if (!archivo?.buffer?.length)
      throw invalido('archivo', 'Elige el extracto que descargaste del banco.', 'DATO_OBLIGATORIO');
    return archivo.buffer;
  }

  /** En un envío con archivo, lo demás llega como texto JSON en `datos`. */
  private datos(body: Fila): Fila {
    if (body?.datos === undefined || body.datos === '') return {};
    try {
      const datos = JSON.parse(String(body.datos)) as unknown;
      if (datos && typeof datos === 'object' && !Array.isArray(datos)) return datos as Fila;
    } catch {
      // Se informa abajo, igual que un JSON que no es un objeto.
    }
    throw invalido('datos', 'Los datos del extracto no son válidos.');
  }

  private async leer(cuenta: CuentaBancaria, contenido: Buffer, datos: Fila): Promise<Leido> {
    const huellaArchivo = createHash('sha256').update(contenido).digest('hex');
    const pedido = { contenido, elegido: datos.formato, guardado: cuenta.formato, hoy: hoyLaPaz() };
    return { cuenta, huellaArchivo, ...(await leerAparte(pedido)) };
  }

  private async comparar(manager: EntityManager, { cuenta, lectura }: Leido) {
    const { movimientos } = lectura;
    if (!movimientos.length) return { filas: [], guardados: [] };
    const fechas = [movimientos[0].fecha, movimientos[movimientos.length - 1].fecha];
    const guardados = await this.repository.guardados(manager, cuenta.id, fechas[0], fechas[1]);
    return { filas: compararConGuardados(movimientos, guardados).filas, guardados };
  }

  /** El primer extracto dice desde cuándo y con qué saldo se empieza; uno más antiguo lo corre hacia atrás. */
  private async fijarPartida(
    manager: EntityManager,
    { cuenta, formato, lectura }: Leido,
    nuevas: Comparado[],
    desde: string,
    datos: Fila,
  ) {
    await manager.query(
      `UPDATE contabilidad.cuenta_bancaria SET formato = $2::jsonb WHERE id_cuenta_bancaria = $1 AND formato IS DISTINCT FROM $2::jsonb`,
      [cuenta.id, JSON.stringify(formato)],
    );
    if (cuenta.saldo_inicial === null || cuenta.desde === null) {
      const saldo =
        lectura.saldo_inicial ??
        (datos.saldo_inicial === undefined ? null : leerBs(datos.saldo_inicial, 'saldo_inicial'));
      if (saldo === null) {
        throw invalido('saldo_inicial', 'El extracto no dice con qué saldo empieza: escríbelo.', 'DATO_OBLIGATORIO');
      }
      await this.actualizarPartida(manager, cuenta.id, desde, saldo);
    } else if (desde < cuenta.desde) {
      const limite = cuenta.desde;
      const antes = nuevas.filter(({ fecha }) => fecha < limite).reduce((suma, { importe }) => suma + importe, 0);
      await this.actualizarPartida(manager, cuenta.id, desde, cuenta.saldo_inicial - antes);
    }
  }

  /** Al anular el extracto más antiguo se vuelve a empezar en el que le sigue. Sin ninguno, lo dirá el próximo. */
  private async devolverPartida(manager: EntityManager, cuenta: CuentaBancaria, anulado: string): Promise<void> {
    const siguiente = await this.repository.primero(manager, cuenta.id, anulado);
    if (!siguiente) return this.actualizarPartida(manager, cuenta.id, null, null);
    if (cuenta.desde === null || siguiente.desde <= cuenta.desde) return;
    if (siguiente.conciliado_antes) {
      throw conflicto(
        'EXTRACTO_EN_USO',
        `Hay cobros o pagos anteriores al ${siguiente.desde.split('-').reverse().join('/')} ya conciliados. Deshaz primero esos emparejamientos.`,
      );
    }
    const saldo = siguiente.saldo_inicial ?? (cuenta.saldo_inicial as number) + siguiente.anulado_antes;
    await this.actualizarPartida(manager, cuenta.id, siguiente.desde, saldo);
  }

  private async actualizarPartida(
    manager: EntityManager,
    id: string,
    desde: string | null,
    saldo: number | null,
  ): Promise<void> {
    await manager.query(
      `UPDATE contabilidad.cuenta_bancaria SET desde = $2, saldo_inicial = $3 WHERE id_cuenta_bancaria = $1`,
      [id, desde, aTextoONulo(saldo)],
    );
  }
}
