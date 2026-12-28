import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { Anulado } from '../../contabilidad/asiento/anulacion.service';
import type { SesionCobros } from '../caja/sesion-cobros';
import {
  bloquearAlumnos,
  conflicto,
  exigirClave,
  exigirNoSerAlumno,
  hoyDe,
  numerarAsientos,
  separacion,
  siguienteNumero,
  versionDeFila,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import { conPartidas } from '../deudas/saldo-a-favor';
import { AsientoPaqueteService } from '../paquetes/asiento-paquete.service';
import { exigirClasesCerradas } from '../paquetes/clases-sin-cerrar';
import { PaqueteFila, PaquetesLectura } from '../paquetes/paquetes.lectura';
import { exigirConfirmado } from '../paquetes/sesion-paquetes';
import type { PedirHorasAFavorDto, ResolverHorasAFavorDto } from './horas-a-favor.dto';
import { HorasAFavorFila, HorasAFavorLectura } from './horas-a-favor.lectura';

/**
 * Devolver lo que queda de un paquete ya usado: sus horas libres pasan, por lo que costaron, a saldo a favor.
 * Lo pide quien atiende y otra persona le da el check. Lo reservado y lo usado no se toca.
 */
@Injectable()
export class HorasAFavorService {
  constructor(
    private readonly lectura: HorasAFavorLectura,
    private readonly idempotencia: IdempotenciaService,
    private readonly cuentas: CuentasCobrosService,
    private readonly asiento: AsientoPaqueteService,
    private readonly paquetes: PaquetesLectura,
  ) {}

  pedir(sesion: SesionCobros, cuerpo: PedirHorasAFavorDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const { idPersona } = sesion;
    return this.idempotencia.ejecutar('horas.pedir', solicitud, cuerpo, async (manager) => {
      const { alumno } = await this.paquetes.uno(manager, cuerpo.id_paquete);
      exigirNoSerAlumno(idPersona, [alumno.id]);
      await bloquearAlumnos(manager, [alumno.id]);
      const paquete = await this.paquetes.uno(manager, cuerpo.id_paquete);
      const [previo] = (await manager.query(
        `SELECT numero FROM contabilidad.horas_a_favor WHERE id_paquete_alumno = $1 AND estado = 'PROPUESTO'`,
        [paquete.id],
      )) as Array<{ numero: string }>;
      if (previo) throw conflicto('YA_EXISTE', `Ya se pidió en ${previo.numero}. Espera a que se resuelva.`, previo);
      const { minutos, valor } = await this.libre(manager, paquete);
      const fecha = await hoyDe(manager);
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.horas_a_favor (numero, id_paquete_alumno, id_estudiante, fecha, minutos, valor, motivo, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id_horas_a_favor::text AS id`,
        [
          await siguienteNumero(manager, 'HF', fecha),
          ...[paquete.id, alumno.id, fecha, minutos, valor, cuerpo.motivo, idPersona],
        ],
      )) as Array<{ id: string }>;
      return this.lectura.vista(manager, sesion, id);
    });
  }

  aprobar(sesion: SesionCobros, id: string, cuerpo: ResolverHorasAFavorDto, solicitud: SolicitudIdempotente) {
    return this.resolver('aprobar', sesion, id, cuerpo, solicitud, async (manager, fila) => {
      const { idPersona } = sesion;
      const paquete = await this.paquetes.uno(manager, fila.paquete.id);
      const { minutos, valor } = await this.libre(manager, paquete);
      if (minutos !== fila.minutos || aCentavos(valor) !== aCentavos(fila.valor)) {
        throw conflicto(
          'HORAS_CAMBIARON',
          `Al paquete ${paquete.numero} le quedan ${minutos} minutos libres y se pidió por ${fila.minutos}. Recházalo y vuelve a pedirlo.`,
          { minutos, valor },
        );
      }
      const fecha = await hoyDe(manager);
      const deudas = await this.deudaDelPaquete(manager, paquete, aCentavos(valor));
      const aDeuda = Object.values(deudas).reduce((suma, importe) => suma + aCentavos(importe), 0);
      const aFavor = aCentavos(valor) - aDeuda;
      const movimientos = [
        { id_cuenta: await this.cuentas.de(manager, 'PAQUETE', fila.alumno.id), debe: aCentavos(valor), haber: 0 },
      ];
      for (const [cuenta, haber] of [
        ['CXC_ALUMNO', aDeuda],
        ['SALDO_A_FAVOR', aFavor],
      ] as const) {
        if (haber)
          movimientos.push({ id_cuenta: await this.cuentas.de(manager, cuenta, fila.alumno.id), debe: 0, haber });
      }
      const idTransaccion = await conPartidas(manager, { cobradas: deudas }, () =>
        this.asiento.crear(manager, idPersona, {
          ...{ fecha, tipo: 'PAQUETE_A_FAVOR', alumno: fila.alumno.id, movimientos },
          glosa: `${fila.numero} · ${minutos} minutos de ${paquete.numero} a saldo a favor`,
        }),
      );
      await manager.query(
        `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, id_transaccion, motivo, id_usuario)
         VALUES ($1, 'VENCIMIENTO', $2, $3, $4, $5, $6)`,
        [paquete.id, minutos, fecha, idTransaccion, `${fila.numero}: ${fila.motivo}`.slice(0, 200), idPersona],
      );
      await manager.query(
        `UPDATE contabilidad.horas_a_favor SET estado = 'APROBADO', fecha = $2, a_deuda = $3, id_transaccion = $4, resuelto_por = $5,
                resuelto_en = now(), resuelto_motivo = $6, id_usuario_modificacion = $5 WHERE id_horas_a_favor = $1`,
        [id, fecha, aImporte(aDeuda), idTransaccion, idPersona, cuerpo.motivo?.trim() || null],
      );
      await numerarAsientos(manager);
    });
  }

  rechazar(sesion: SesionCobros, id: string, cuerpo: ResolverHorasAFavorDto, solicitud: SolicitudIdempotente) {
    return this.resolver('rechazar', sesion, id, cuerpo, solicitud, async (manager) => {
      await manager.query(
        `UPDATE contabilidad.horas_a_favor SET estado = 'RECHAZADO', resuelto_por = $2, resuelto_en = now(), resuelto_motivo = $3,
                id_usuario_modificacion = $2 WHERE id_horas_a_favor = $1`,
        [id, sesion.idPersona, cuerpo.motivo?.trim() || null],
      );
    });
  }

  // ── Lo que pide el proceso contable ─────────────────────────────────────────────────────

  async antesDeRevertir(manager: EntityManager, id: string, idPersona?: string): Promise<void> {
    const { alumno } = await this.bloquear(manager, id);
    exigirNoSerAlumno(idPersona, [alumno.id]);
  }

  /** Las horas vuelven al paquete, y si su plazo ya pasó, vuelven vencidas. */
  async alRevertir(manager: EntityManager, id: string, anulado: Anulado): Promise<void> {
    const { paquete, minutos, valor } = await this.lectura.fila(manager, id);
    const { fecha, idReversion, motivo, idPersona } = anulado;
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, valor, fecha, id_transaccion, motivo, id_usuario)
       VALUES ($1, 'REACTIVACION', $2, $3, $4, $5, left($6, 200), $7)`,
      [paquete.id, minutos, valor, fecha, idReversion, motivo, idPersona],
    );
    await manager.query(
      `UPDATE contabilidad.horas_a_favor SET estado = 'ANULADO', motivo_anulacion = left($2, 200), id_usuario_modificacion = $3
        WHERE id_horas_a_favor = $1`,
      [id, motivo, idPersona],
    );
  }

  private async bloquear(manager: EntityManager, id: string): Promise<HorasAFavorFila> {
    await bloquearAlumnos(manager, [(await this.lectura.fila(manager, id)).alumno.id]);
    await manager.query(`SELECT 1 FROM contabilidad.horas_a_favor WHERE id_horas_a_favor = $1 FOR UPDATE`, [id]);
    return this.lectura.fila(manager, id);
  }

  private resolver(
    operacion: string,
    sesion: SesionCobros,
    id: string,
    cuerpo: ResolverHorasAFavorDto,
    solicitud: SolicitudIdempotente,
    trabajo: (manager: EntityManager, fila: HorasAFavorFila) => Promise<void>,
  ) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar(`horas.${operacion}`, solicitud, { id, ...cuerpo }, async (manager) => {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const fila = await this.bloquear(manager, id);
      if (fila.version_fila !== cuerpo.version_fila) {
        throw versionDeFila(await this.lectura.vista(manager, sesion, id));
      }
      if (fila.estado !== 'PROPUESTO') {
        throw conflicto('TRANSICION_NO_PERMITIDA', `El documento ${fila.numero} ya no espera el check.`);
      }
      exigirNoSerAlumno(sesion.idPersona, [fila.alumno.id]);
      if (fila.pedido_por.id === sesion.idPersona)
        throw separacion('Tú lo pediste: tiene que resolverlo otra persona.');
      await trabajo(manager, fila);
      return this.lectura.vista(manager, sesion, id);
    });
  }

  /** Las horas que nadie usó ni reservó, y lo que costaron. */
  private async libre(manager: EntityManager, paquete: PaqueteFila): Promise<{ minutos: number; valor: string }> {
    exigirConfirmado(paquete);
    const minutos = paquete.minutos - paquete.reservados - paquete.usados - paquete.vencidos;
    const [{ valor }] = (await manager.query(
      `SELECT contabilidad.fn_paquete_valor(precio, minutos, reservados + usados + vencidos, valor_usado + valor_reservado, $2)::numeric(12,2)::text AS valor
         FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1 FOR UPDATE`,
      [paquete.id, minutos],
    )) as Array<{ valor: string }>;
    if (paquete.estado === 'ANULADO' || minutos === 0 || !aCentavos(valor)) {
      throw conflicto('PAQUETE_CERRADO', `El paquete ${paquete.numero} ya no tiene horas libres.`);
    }
    await exigirClasesCerradas(manager, paquete, 'todavía puede usarse');
    return { minutos, valor };
  }

  /** Si el paquete se quedó debiendo, no se le devuelve lo que nunca pagó: baja primero esa deuda. */
  private async deudaDelPaquete(manager: EntityManager, { id_asiento }: PaqueteFila, hasta: number) {
    const partidas = (await manager.query(
      `SELECT id_partida::text AS id, GREATEST(saldo - contabilidad.fn_apartado_partida(id_partida), 0)::numeric(12,2)::text AS saldo
         FROM contabilidad.partida_abierta WHERE id_transaccion = $1 AND entidad_tipo = 'ESTUDIANTE_CXC' AND importe > 0 ORDER BY id_partida`,
      [id_asiento],
    )) as Array<{ id: string; saldo: string }>;
    const elegidas: Record<string, string> = {};
    let resta = hasta;
    for (const { id, saldo } of partidas) {
      const parte = Math.min(resta, aCentavos(saldo));
      if (!parte) continue;
      elegidas[id] = aImporte(parte);
      resta -= parte;
    }
    return elegidas;
  }
}
