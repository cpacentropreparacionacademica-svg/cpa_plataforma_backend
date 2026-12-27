import { BadRequestException, ConflictException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { parseEnteroPositivoOpcional, toImporte } from './reportes-query.util';

/**
 * Ciclo de vida del periodo contable.
 *
 * El cierre es una operación contable, no un cambio de estado cualquiera: exige que no
 * queden asientos descuadrados, asientos sin movimientos ni clases en curso dentro del rango.
 */
@Injectable()
export class ContabilidadPeriodosService {
  constructor(private readonly dataSource: DataSource) {}

  async listar() {
    const periodos = (await this.dataSource.query(
      `SELECT id_periodo, codigo, anio, mes, fecha_inicio, fecha_fin, estado,
              fecha_cierre, id_usuario_cierre, motivo_reapertura, fecha_reapertura,
              pendientes_al_cerrar, motivo_pendientes
         FROM contabilidad.periodo_contable
        WHERE LOWER(COALESCE(estado_registro, 'Activo')) = 'activo'
        ORDER BY anio DESC, mes DESC`,
    )) as Array<Record<string, unknown>>;

    return {
      items: periodos.map((periodo) => ({
        idPeriodo: Number(periodo.id_periodo),
        codigo: periodo.codigo,
        anio: Number(periodo.anio),
        mes: Number(periodo.mes),
        fechaInicio: periodo.fecha_inicio,
        fechaFin: periodo.fecha_fin,
        estado: periodo.estado,
        fechaCierre: periodo.fecha_cierre ?? null,
        motivoReapertura: periodo.motivo_reapertura ?? null,
        pendientesAlCerrar: periodo.pendientes_al_cerrar ?? 0,
        motivoPendientes: periodo.motivo_pendientes ?? null,
      })),
    };
  }

  async crear(body: Record<string, unknown>, authUserId?: string) {
    const anio = parseEnteroPositivoOpcional(body.anio, 'anio');
    const mes = parseEnteroPositivoOpcional(body.mes, 'mes');

    if (!anio || !mes || mes > 12 || anio < 2000 || anio > 2200) {
      throw new BadRequestException('anio (2000-2200) y mes (1-12) son obligatorios para crear un periodo contable.');
    }

    const codigo = `${anio}-${String(mes).padStart(2, '0')}`;

    try {
      const [periodo] = (await this.dataSource.query(
        `INSERT INTO contabilidad.periodo_contable
           (codigo, anio, mes, fecha_inicio, fecha_fin, estado, id_usuario_creador)
         VALUES ($1, $2::smallint, $3::smallint,
                 make_date($2::int, $3::int, 1),
                 (make_date($2::int, $3::int, 1) + INTERVAL '1 month' - INTERVAL '1 day')::date,
                 'ABIERTO', $4)
         RETURNING id_periodo, codigo, fecha_inicio, fecha_fin, estado`,
        [codigo, anio, mes, authUserId || null],
      )) as Array<Record<string, unknown>>;

      return {
        success: true,
        message: `Periodo contable ${codigo} creado.`,
        data: periodo,
      };
    } catch (error) {
      const httpException = toHttpDatabaseException(error);
      if (httpException) throw httpException;
      throw error;
    }
  }

  /**
   * Cierra un periodo tras verificar que su contenido contable es consistente.
   *
   * Todo ocurre en una transacción. El paso a EN_CIERRE toma el bloqueo exclusivo del mes
   * (trigger de la migración 037): espera a los asientos en curso y detiene a los nuevos.
   * Solo entonces se verifica, sobre datos que ya no pueden cambiar.
   */
  async cerrar(idPeriodo: string, body: Record<string, unknown>, authUserId?: string) {
    const motivo = leerMotivo(body?.motivo_pendientes);
    return this.enTransaccion(async (manager) => {
      const periodo = await this.bloquearPeriodo(manager, idPeriodo);
      if (periodo.estado === 'CERRADO') {
        throw new ConflictException(`El periodo ${periodo.codigo} ya está cerrado.`);
      }
      if (periodo.estado !== 'EN_CIERRE') {
        await manager.query(`UPDATE contabilidad.periodo_contable SET estado = 'EN_CIERRE' WHERE id_periodo = $1`, [
          periodo.id_periodo,
        ]);
      }

      const verificacion = await this.verificar(manager, periodo);
      await this.exigirCobrosRevisados(manager, periodo, motivo);
      const cerrado = primeraFila(
        await manager.query(
          `UPDATE contabilidad.periodo_contable
              SET estado = 'CERRADO',
                  fecha_cierre = now(),
                  id_usuario_cierre = $2,
                  motivo_pendientes = $3,
                  fecha_modificacion = now(),
                  id_usuario_modificacion = $2,
                  version_registro = COALESCE(version_registro, 1) + 1
            WHERE id_periodo = $1
            RETURNING id_periodo, codigo, estado, fecha_cierre, pendientes_al_cerrar, motivo_pendientes`,
          [periodo.id_periodo, authUserId || null, motivo],
        ),
      );

      return {
        success: true,
        message: `Periodo ${periodo.codigo} cerrado correctamente.`,
        data: { periodo: cerrado, verificacion },
      };
    });
  }

  /** La reapertura exige motivo y queda auditada; es la operación más restringida. */
  async reabrir(idPeriodo: string, body: Record<string, unknown>, authUserId?: string) {
    const motivo = typeof body.motivo === 'string' ? body.motivo.trim() : '';
    if (!motivo) {
      throw new BadRequestException('motivo es obligatorio para reabrir un periodo contable.');
    }

    return this.enTransaccion(async (manager) => {
      const periodo = await this.bloquearPeriodo(manager, idPeriodo);
      if (periodo.estado !== 'CERRADO') {
        throw new ConflictException(
          `Solo se reabren periodos cerrados. El periodo ${periodo.codigo} está ${periodo.estado}.`,
        );
      }

      const reabierto = primeraFila(
        await manager.query(
          `UPDATE contabilidad.periodo_contable
              SET estado = 'REABIERTO',
                  motivo_reapertura = $2,
                  fecha_reapertura = now(),
                  id_usuario_reapertura = $3,
                  fecha_modificacion = now(),
                  id_usuario_modificacion = $3,
                  version_registro = COALESCE(version_registro, 1) + 1
            WHERE id_periodo = $1
            RETURNING id_periodo, codigo, estado, motivo_reapertura, fecha_reapertura`,
          [periodo.id_periodo, motivo, authUserId || null],
        ),
      );

      return { success: true, message: `Periodo ${periodo.codigo} reabierto.`, data: reabierto };
    });
  }

  /** Cada asiento cuadra, y el libro que se imprime suma lo mismo que los asientos. */
  private async verificar(manager: EntityManager, periodo: Record<string, unknown>) {
    const [fila] = (await manager.query(
      `SELECT COUNT(*) FILTER (WHERE NOT balanceado)::int AS descuadrados,
              COUNT(*) FILTER (WHERE lineas = 0)::int     AS sin_movimientos,
              COALESCE(SUM(total_debe), 0)  AS total_debe,
              COALESCE(SUM(total_haber), 0) AS total_haber,
              (SELECT COALESCE(SUM(debe), 0) FROM contabilidad.v_movimiento_contable
                WHERE fecha_transaccion BETWEEN $1::date AND $2::date) AS libro_debe,
              (SELECT COALESCE(SUM(haber), 0) FROM contabilidad.v_movimiento_contable
                WHERE fecha_transaccion BETWEEN $1::date AND $2::date) AS libro_haber
         FROM contabilidad.v_asiento_integridad
        WHERE fecha_transaccion BETWEEN $1::date AND $2::date`,
      [periodo.fecha_inicio, periodo.fecha_fin],
    )) as Array<Record<string, unknown>>;

    const descuadrados = Number(fila.descuadrados);
    const sinMovimientos = Number(fila.sin_movimientos);
    if (descuadrados > 0 || sinMovimientos > 0) {
      throw new ConflictException(
        `No se puede cerrar el periodo ${periodo.codigo}: hay ${descuadrados} asiento(s) descuadrado(s) ` +
          `y ${sinMovimientos} asiento(s) sin movimientos. Corrígelos antes del cierre.`,
      );
    }

    // Con el mes cerrado ya no se podría cerrar la clase: el suyo es el del día en que empezó de verdad.
    // Cuentan también las que quedaron por regularizar.
    const [{ en_curso: enCurso }] = (await manager.query(
      `SELECT COUNT(*)::int AS en_curso
         FROM servicios_educativos.cita c JOIN servicios_educativos.clase_por_hora real USING (id_clase)
        WHERE c.estado = 'EN_CURSO' AND real.hora_llegada >= $1::date AND real.hora_llegada < $2::date + 1`,
      [periodo.fecha_inicio, periodo.fecha_fin],
    )) as Array<{ en_curso: number }>;
    if (enCurso > 0) {
      throw new ConflictException(
        `No se puede cerrar el periodo ${periodo.codigo}: hay ${enCurso} clase(s) del calendario en curso. ` +
          'Ciérralas o pide a coordinación que las cierre.',
      );
    }

    const [debe, haber] = [toImporte(fila.total_debe), toImporte(fila.total_haber)];
    const [libroDebe, libroHaber] = [toImporte(fila.libro_debe), toImporte(fila.libro_haber)];
    if (debe !== haber || libroDebe !== debe || libroHaber !== haber) {
      throw new ConflictException(
        `No se puede cerrar el periodo ${periodo.codigo}: el libro diario (debe ${libroDebe}, haber ${libroHaber}) ` +
          `no coincide con los asientos (debe ${debe}, haber ${haber}).`,
      );
    }
    return { totalDebe: debe, totalHaber: haber, cuadrado: true };
  }

  /** La base exige lo mismo (077); aquí se responde con los números para que la pantalla los muestre. */
  private async exigirCobrosRevisados(manager: EntityManager, periodo: Record<string, unknown>, motivo: string | null) {
    const [datos] = (await manager.query(
      `SELECT COUNT(*) FILTER (WHERE estado = 'POR_CONFIRMAR')::int AS por_confirmar,
              COUNT(*) FILTER (WHERE estado = 'OBSERVADA')::int
                + (SELECT COUNT(*)::int FROM contabilidad.v_clase_sin_declarar WHERE fecha BETWEEN $1::date AND $2::date) 
                + (SELECT COUNT(*)::int FROM contabilidad.cobro_caja WHERE estado = 'OBSERVADO' AND fecha BETWEEN $1::date AND $2::date) AS observadas,
              COUNT(*) FILTER (WHERE estado = 'POR_CONFIRMAR' AND EXISTS (SELECT 1 FROM contabilidad.declaracion_alumno a
                WHERE a.id_declaracion = d.id_declaracion AND a.version = d.version AND a.por_autorizar > 0))::int AS rebajas_por_autorizar,
              (SELECT COUNT(*)::int FROM contabilidad.paquete_alumno
                WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND id_cobro IS NULL AND fecha_venta BETWEEN $1::date AND $2::date) AS paquetes_por_confirmar,
              (SELECT COUNT(*)::int FROM contabilidad.cobro_caja WHERE estado = 'POR_REVISAR' AND fecha BETWEEN $1::date AND $2::date) AS cobros_por_revisar,
              (SELECT COUNT(*)::int FROM contabilidad.rebaja_deuda b LEFT JOIN contabilidad.cobro_caja c USING (id_cobro)
                WHERE b.estado IN ('POR_AUTORIZAR', 'POR_REVISAR') AND COALESCE(c.estado, 'REVISADO') NOT IN ('POR_REVISAR', 'OBSERVADO')
                  AND b.fecha BETWEEN $1::date AND $2::date) AS rebajas_por_revisar
         FROM contabilidad.declaracion_cobro d WHERE fecha BETWEEN $1::date AND $2::date`,
      [periodo.fecha_inicio, periodo.fecha_fin],
    )) as Array<{
      por_confirmar: number;
      observadas: number;
      rebajas_por_autorizar: number;
      paquetes_por_confirmar: number;
      cobros_por_revisar: number;
      rebajas_por_revisar: number;
    }>;
    const enEspera =
      datos.por_confirmar + datos.paquetes_por_confirmar + datos.cobros_por_revisar + datos.rebajas_por_revisar;
    if (!datos.observadas && (!enEspera || motivo)) return;
    const pendientes = [
      `${datos.por_confirmar} cobro(s) por confirmar${datos.rebajas_por_autorizar ? `, ${datos.rebajas_por_autorizar} con una rebaja por autorizar` : ''}`,
      ...(datos.paquetes_por_confirmar ? [`${datos.paquetes_por_confirmar} paquete(s) por confirmar`] : []),
      ...(datos.cobros_por_revisar ? [`${datos.cobros_por_revisar} cobro(s) de caja sin check`] : []),
      ...(datos.rebajas_por_revisar ? [`${datos.rebajas_por_revisar} rebaja(s) de deuda sin resolver`] : []),
    ].join(' y ');
    throw new ErrorNegocio(
      HttpStatus.CONFLICT,
      datos.observadas
        ? `El periodo ${periodo.codigo} tiene ${datos.observadas} cobro(s) observado(s). Quien los registró debe corregirlos antes del cierre.`
        : `El periodo ${periodo.codigo} tiene ${pendientes}. Confírmalos o escribe por qué se cierra sin ellos.`,
      { code: 'DECLARACIONES_PENDIENTES', field: datos.observadas ? undefined : 'motivo_pendientes', datos },
    );
  }

  private async enTransaccion<T>(trabajo: (manager: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        // Si alguien deja un asiento a medias, el cierre avisa en vez de quedarse esperando.
        await manager.query(`SET LOCAL lock_timeout = '10s'`);
        return trabajo(manager);
      });
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
  }

  private async bloquearPeriodo(manager: EntityManager, idPeriodo: string): Promise<Record<string, unknown>> {
    const id = Number(idPeriodo);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BadRequestException('El periodo indicado no es válido.');
    }
    const [periodo] = (await manager.query(
      `SELECT id_periodo, codigo, estado, fecha_inicio, fecha_fin
         FROM contabilidad.periodo_contable
        WHERE id_periodo = $1
          AND LOWER(COALESCE(estado_registro, 'Activo')) = 'activo'
          FOR UPDATE`,
      [id],
    )) as Array<Record<string, unknown>>;

    if (!periodo) throw new NotFoundException(`No existe el periodo contable ${id}.`);
    return periodo;
  }
}

function leerMotivo(valor: unknown): string | null {
  if (valor === undefined || valor === null || valor === '') return null;
  const motivo = typeof valor === 'string' ? valor.trim() : '';
  if (motivo.length < 3 || motivo.length > 200) {
    throw new BadRequestException('El motivo para cerrar con cobros por confirmar lleva entre 3 y 200 letras.');
  }
  return motivo;
}

/** TypeORM devuelve `[filas, cantidad]` en un UPDATE … RETURNING, no las filas. */
function primeraFila(resultado: unknown): Record<string, unknown> {
  const lista = resultado as unknown[];
  return (Array.isArray(lista[0]) ? lista[0][0] : lista[0]) as Record<string, unknown>;
}
