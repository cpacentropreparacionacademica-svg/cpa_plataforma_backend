import { HttpStatus, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { conIndice, ErrorNegocio } from '../../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFechaContable } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { EstadoCitaService } from '../../agenda/servicios/estado-cita.service';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import {
  bloquearAlumnos,
  conflicto,
  exigirClave,
  hoyDe,
  numerarAsientos,
  regla,
  separacion,
  versionDeFila,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import { lineasDeDeclaracion } from '../dominio/asiento-declaracion';
import { conPartidas, elegirSaldoAFavor, juntarSaldos, SaldoElegido } from '../deudas/saldo-a-favor';
import { ReservasService } from '../paquetes/reservas.service';
import type { ConfirmarDto, ConfirmarVariasDto, ContarDto, ObservarDto } from './bandeja.dto';
import {
  DeclaracionesLectura,
  DeclaracionFila,
  motivoDeDiferencia,
  paquetesSinConfirmar,
  rebajaPendiente,
  SesionContable,
} from './declaraciones.lectura';

interface Contado {
  efectivo: string;
  qr: string;
}

/**
 * Lo que hace el contador con una declaración. Confirmar es el único momento en que lo cobrado
 * entra a los libros: el asiento, el consumo del paquete, la deuda y el estado de la clase
 * cambian en una sola transacción.
 *
 * Orden de los bloqueos, siempre el mismo: turno de la agenda, declaraciones por id, alumnos.
 */
@Injectable()
export class ConfirmacionService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly lectura: DeclaracionesLectura,
    private readonly asientos: AsientoService,
    private readonly cuentas: CuentasCobrosService,
    private readonly reservas: ReservasService,
    private readonly citas: EstadoCitaService,
  ) {}

  contar(sesion: SesionContable, id: string, cuerpo: ContarDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('contar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, sesion, id, cuerpo.version_fila);
      await this.anotarContado(manager, sesion, fila, {
        efectivo: cuerpo.efectivo_recibido,
        qr: cuerpo.qr_recibido,
      });
      return this.lectura.una(manager, sesion, id);
    });
  }

  observar(sesion: SesionContable, id: string, cuerpo: ObservarDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.ejecutar('observar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, sesion, id, cuerpo.version_fila);
      // Con el mes cerrado el tutor ya no podría corregirla: quedaría observada para siempre.
      await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fila.fecha]);
      const contado = this.contado(fila, cuerpo);
      if (fila.origen !== 'CANCELACION_TARDIA') {
        await this.citas.observar(manager, fila.id_cita, sesion.idPersona, cuerpo.motivo);
      }
      await manager.query(
        `UPDATE contabilidad.declaracion_cobro
            SET estado = 'OBSERVADA', observacion = $2, efectivo_recibido = $3, qr_recibido = $4,
                contada_por = CASE WHEN $3::numeric IS NULL THEN NULL ELSE $5::bigint END, id_usuario_modificacion = $5
          WHERE id_declaracion = $1`,
        [id, cuerpo.motivo, contado?.efectivo ?? null, contado?.qr ?? null, sesion.idPersona],
      );
      return this.lectura.una(manager, sesion, id);
    });
  }

  confirmar(sesion: SesionContable, id: string, cuerpo: ConfirmarDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.ejecutar('confirmar', solicitud, { id, ...cuerpo }, async (manager) => {
      await this.confirmarUna(manager, sesion, await this.tomar(manager, sesion, id, cuerpo.version_fila), cuerpo);
      await numerarAsientos(manager);
      return this.lectura.una(manager, sesion, id);
    });
  }

  /** Todas o ninguna: si una no se puede confirmar, el error dice cuál y no cambia nada. */
  confirmarVarias(sesion: SesionContable, { declaraciones }: ConfirmarVariasDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const ids = declaraciones.map(({ id }) => id);
    const repetida = ids.findIndex((id, index) => ids.indexOf(id) !== index);
    if (repetida >= 0) throw regla('DUPLICADO', 'id', 'La misma declaración está dos veces.', repetida);
    return this.ejecutar('confirmar-varias', solicitud, { declaraciones }, async (manager) => {
      await manager.query(
        `SELECT 1 FROM contabilidad.declaracion_cobro WHERE id_declaracion = ANY ($1::bigint[]) ORDER BY id_declaracion FOR UPDATE`,
        [ids],
      );
      await bloquearAlumnos(manager, await this.alumnosDe(manager, ids));
      for (const [index, pedida] of declaraciones.entries()) {
        try {
          const fila = await this.tomar(manager, sesion, pedida.id, pedida.version_fila);
          await this.confirmarUna(manager, sesion, fila, pedida);
        } catch (error) {
          throw conIndice(error, index);
        }
      }
      await numerarAsientos(manager);
      const vistas = [];
      for (const id of ids) vistas.push(await this.lectura.una(manager, sesion, id));
      return { confirmadas: vistas.length, declaraciones: vistas };
    });
  }

  ejecutar<T>(
    operacion: string,
    solicitud: SolicitudIdempotente,
    contenido: unknown,
    trabajo: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.idempotencia.ejecutar(`declaracion.${operacion}`, solicitud, contenido, async (manager) => {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      return trabajo(manager);
    });
  }

  /** La declaración bloqueada, en la versión que se veía, abierta y de otra persona. */
  async tomar(manager: EntityManager, sesion: SesionContable, id: string, version: number) {
    await this.lectura.fila(manager, id);
    await manager.query(`SELECT 1 FROM contabilidad.declaracion_cobro WHERE id_declaracion = $1 FOR UPDATE`, [id]);
    const fila = await this.lectura.fila(manager, id);
    if (fila.version_fila !== version) throw versionDeFila(await this.lectura.una(manager, sesion, id));
    if (fila.estado !== 'POR_CONFIRMAR' && fila.estado !== 'OBSERVADA') {
      throw conflicto('TRANSICION_NO_PERMITIDA', `La declaración ${fila.numero} ya no está por confirmar.`);
    }
    if (fila.declarantes.includes(sesion.idPersona)) {
      throw separacion('Tú declaraste este cobro o es de tu clase: tiene que revisarlo otra persona.');
    }
    return fila;
  }

  private contado(fila: DeclaracionFila, cuerpo: ConfirmarDto | ObservarDto): Contado | null {
    const efectivo = cuerpo.efectivo_recibido ?? fila.efectivo_recibido;
    const qr = cuerpo.qr_recibido ?? fila.qr_recibido;
    return efectivo !== null && qr !== null ? { efectivo, qr } : null;
  }

  private async anotarContado(
    manager: EntityManager,
    sesion: SesionContable,
    { id }: DeclaracionFila,
    contado: Contado,
  ) {
    await manager.query(
      `UPDATE contabilidad.declaracion_cobro
          SET efectivo_recibido = $2, qr_recibido = $3, contada_por = $4, id_usuario_modificacion = $4 WHERE id_declaracion = $1`,
      [id, contado.efectivo, contado.qr, sesion.idPersona],
    );
  }

  private async confirmarUna(
    manager: EntityManager,
    sesion: SesionContable,
    fila: DeclaracionFila,
    cuerpo: ConfirmarDto,
  ): Promise<void> {
    const rebaja = rebajaPendiente(fila);
    if (rebaja) {
      throw conflicto(
        'REBAJA_POR_AUTORIZAR',
        `La declaración ${fila.numero} tiene Bs ${aImporte(rebaja)} de rebaja por autorizar. Administración debe aprobarla o rechazarla.`,
      );
    }
    const paquetes = paquetesSinConfirmar(fila);
    if (paquetes.length) {
      throw conflicto(
        'PAQUETE_POR_CONFIRMAR',
        `La clase usa horas de ${paquetes.join(', ')}, que todavía no se confirmó. Confirma primero ese paquete.`,
        { paquetes },
      );
    }
    const contado = this.contado(fila, cuerpo);
    if (!contado) {
      throw regla('FALTA_CONTAR', 'efectivo_recibido', 'Anota primero cuánto efectivo y cuánto QR llegó de verdad.');
    }
    const qr = fila.alumnos.reduce((total, alumno) => total + aCentavos(alumno.qr), 0);
    if (aCentavos(contado.qr) !== qr) {
      throw regla(
        'QR_NO_COINCIDE',
        'qr_recibido',
        `Se declararon Bs ${aImporte(qr)} por QR y en el banco hay Bs ${aImporte(aCentavos(contado.qr))}. Obsérvala para que el tutor la corrija.`,
      );
    }
    const motivo = motivoDeDiferencia(fila, contado.efectivo, cuerpo.motivo_diferencia);
    const fecha = await this.fechaContable(manager, fila, cuerpo.fecha_contable);
    await bloquearAlumnos(
      manager,
      fila.alumnos.map(({ id }) => id),
    );
    const consumos = await this.reservas.tomados(manager, fila.id);
    const venta = consumos.reduce((ultima, { fecha_contable: una }) => (una && una > ultima ? una : ultima), '');
    if (venta > fecha) {
      throw regla(
        'FECHA_INVALIDA',
        'fecha_contable',
        `El paquete que usa esta clase se asentó el ${venta}: elige esa fecha contable o una posterior.`,
      );
    }
    const costoDe = (id: string) =>
      aImporte(
        consumos.filter((c) => c.id_estudiante === id).reduce((total, { valor }) => total + aCentavos(valor), 0),
      );
    // Con el dinero que ya existía el día de la clase, aunque se asiente otro: es el que se apartó.
    const elegidos = new Map<string, SaldoElegido>();
    for (const { id, saldo_a_favor } of fila.alumnos) {
      elegidos.set(id, await elegirSaldoAFavor(manager, id, fila.fecha, aCentavos(saldo_a_favor)));
    }
    const lineas = lineasDeDeclaracion(
      fila.alumnos.map((alumno) => ({
        ...alumno,
        costo_paquete: costoDe(alumno.id),
        saldo_en_deuda: aImporte(elegidos.get(alumno.id)?.enDeuda ?? 0),
      })),
      fila.tutor.id,
      contado.efectivo,
    );

    let idTransaccion: string | null = null;
    if (lineas.length) {
      const movimientos = await this.cuentas.movimientos(manager, lineas);
      await manager.query(`SELECT set_config('cpa.paquete_motor', 'si', true)`);
      const { transaccion } = await conPartidas(manager, juntarSaldos(elegidos.values()), () =>
        this.asientos.crear(
          manager,
          {
            tipo_transaccion: 'VENTA',
            sub_tipo_transaccion: `COBRO_${fila.origen}`,
            fecha_transaccion: fecha,
            glosa: [fila.numero, fila.numero_clase, fila.materia.nombre, `clase del ${fila.fecha}`]
              .filter(Boolean)
              .join(' · '),
            id_clase_por_hora: fila.id_clase,
            id_cliente: fila.alumnos.length === 1 ? fila.alumnos[0].id : null,
          },
          movimientos,
          sesion.idPersona,
        ),
      );
      await manager.query(`SELECT set_config('cpa.paquete_motor', '', true)`);
      idTransaccion = String(transaccion.id_transaccion);
    }
    await this.reservas.consumir(manager, { ...fila, idPersona: sesion.idPersona }, consumos, idTransaccion);
    if (fila.origen !== 'CANCELACION_TARDIA') await this.citas.confirmar(manager, fila.id_cita, sesion.idPersona);
    await manager.query(
      `UPDATE contabilidad.declaracion_cobro
          SET estado = 'CONFIRMADA', observacion = NULL, efectivo_recibido = $2, qr_recibido = $3, contada_por = $4,
              confirmada_por = $4, confirmada_en = now(), fecha_contable = $5, id_transaccion = $6, id_usuario_modificacion = $4,
              motivo_diferencia = $7
        WHERE id_declaracion = $1`,
      [fila.id, contado.efectivo, contado.qr, sesion.idPersona, fecha, idTransaccion, motivo],
    );
  }

  /** La de la clase. Otra solo se admite después, para no reabrir un periodo que ya se cerró. */
  private async fechaContable(manager: EntityManager, fila: DeclaracionFila, pedida?: string | null): Promise<string> {
    if (!pedida) return fila.fecha;
    const fecha = exigirFechaContable(pedida, 'fecha_contable');
    if (fecha >= fila.fecha && fecha <= (await hoyDe(manager))) return fecha;
    throw new ErrorNegocio(
      HttpStatus.UNPROCESSABLE_ENTITY,
      `La fecha contable va del día de la clase (${fila.fecha}) a hoy.`,
      { code: 'FECHA_INVALIDA', field: 'fecha_contable' },
    );
  }

  private async alumnosDe(manager: EntityManager, ids: string[]): Promise<string[]> {
    const filas = (await manager.query(
      `SELECT DISTINCT a.id_estudiante::text AS id FROM contabilidad.declaracion_alumno a
         JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version) WHERE d.id_declaracion = ANY ($1::bigint[])`,
      [ids],
    )) as Array<{ id: string }>;
    return filas.map(({ id }) => id);
  }
}
