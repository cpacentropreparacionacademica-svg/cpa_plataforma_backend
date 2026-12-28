import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import { conDocumento } from '../caja/documento-en-curso';
import type { SesionCobros } from '../caja/sesion-cobros';
import {
  bloquearAlumnos,
  conflicto,
  esSuyo,
  exigirClave,
  exigirNoSerAlumno,
  hoyDe,
  numerarAsientos,
  regla,
  separacion,
  siguienteNumero,
  versionDeFila,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import { conPartidas, exigirSinSaldoLibre } from '../deudas/saldo-a-favor';
import type { AprobarCastigoDto, ProponerCastigoDto, RechazarCastigoDto } from './castigos.dto';
import { CastigoFila, CastigosLectura } from './castigos.lectura';

/** Dar por perdida una deuda. Contabilidad la propone y dirección la aprueba: solo entonces se asienta. */
@Injectable()
export class CastigosService {
  constructor(
    private readonly lectura: CastigosLectura,
    private readonly idempotencia: IdempotenciaService,
    private readonly cuentas: CuentasCobrosService,
    private readonly asientos: AsientoService,
  ) {}

  listar(sesion: SesionCobros, query: Record<string, unknown>) {
    return this.lectura.listar(sesion, query);
  }

  uno(sesion: SesionCobros, id: string) {
    return this.lectura.uno(sesion, id);
  }

  proponer(sesion: SesionCobros, cuerpo: ProponerCastigoDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const { idPersona } = sesion;
    return this.idempotencia.ejecutar('castigo.proponer', solicitud, cuerpo, async (manager) => {
      const { id_estudiante: alumno, partidas } = cuerpo;
      exigirNoSerAlumno(idPersona, [alumno]);
      await bloquearAlumnos(manager, [alumno]);
      const ids = partidas.map(({ id_partida }) => id_partida);
      const repetida = ids.findIndex((id, index) => ids.indexOf(id) !== index);
      if (repetida >= 0) throw regla('DUPLICADO', 'id_partida', 'La misma deuda está dos veces.', repetida);
      const [previo] = (await manager.query(
        `SELECT g.numero, d.id_partida::text AS id_partida FROM contabilidad.castigo_deuda g JOIN contabilidad.castigo_deuda_detalle d USING (id_castigo)
          WHERE g.estado = 'PROPUESTO' AND d.id_partida = ANY ($1::bigint[]) LIMIT 1`,
        [ids],
      )) as Array<{ numero: string; id_partida: string }>;
      if (previo) {
        throw conflicto('YA_EXISTE', `Esa deuda ya está propuesta en ${previo.numero}. Espera a que se resuelva.`, {
          castigo: previo.numero,
        });
      }
      await this.exigirLibres(manager, alumno, partidas);
      const fecha = await hoyDe(manager);
      const total = partidas.reduce((suma, { importe }) => suma + aCentavos(importe), 0);
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.castigo_deuda (numero, id_estudiante, fecha, importe, motivo, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id_castigo::text AS id`,
        [await siguienteNumero(manager, 'CD', fecha), ...[alumno, fecha, aImporte(total), cuerpo.motivo, idPersona]],
      )) as Array<{ id: string }>;
      await manager.query(
        `INSERT INTO contabilidad.castigo_deuda_detalle (id_castigo, id_partida, importe)
         SELECT $1, x.id_partida, x.importe FROM unnest($2::bigint[], $3::numeric[]) AS x(id_partida, importe)`,
        [id, ids, partidas.map(({ importe }) => importe)],
      );
      return this.lectura.vista(manager, sesion, id);
    });
  }

  /** Se asienta con la fecha en que se aprueba. Desde ahí el alumno ya no debe eso, y si paga es un ingreso. */
  aprobar(
    sesion: SesionCobros,
    id: string,
    cuerpo: AprobarCastigoDto,
    solicitud: SolicitudIdempotente,
    version?: number,
  ) {
    return this.resolver(
      'aprobar',
      sesion,
      id,
      cuerpo,
      solicitud,
      async (manager, fila) => {
        const { idPersona } = sesion;
        await this.exigirLibres(manager, fila.alumno.id, fila.partidas);
        const fecha = await hoyDe(manager);
        const importe = aCentavos(fila.importe) / 100;
        const perdida = await this.cuentas.operativa(manager, 'INCOBRABLE');
        const deuda = await this.cuentas.de(manager, 'CXC_ALUMNO', fila.alumno.id);
        const cobradas = Object.fromEntries(fila.partidas.map((p) => [p.id_partida, p.importe]));
        await conDocumento(manager, fila.numero, async () => {
          const { transaccion } = await conPartidas(manager, { cobradas }, () =>
            this.asientos.crear(
              manager,
              {
                tipo_transaccion: 'GENERAL',
                sub_tipo_transaccion: 'CASTIGO_DEUDA',
                fecha_transaccion: fecha,
                glosa: `${fila.numero} · Deuda dada por perdida`,
                id_cliente: fila.alumno.id,
              },
              [
                { id_cuenta: perdida, debe: importe, haber: 0 },
                { id_cuenta: deuda, debe: 0, haber: importe },
              ],
              idPersona,
            ),
          );
          await manager.query(
            `UPDATE contabilidad.castigo_deuda SET estado = 'APROBADO', fecha = $2, resuelto_por = $3, resuelto_en = now(), resuelto_motivo = $4,
                  id_transaccion = $5, id_usuario_modificacion = $3 WHERE id_castigo = $1`,
            [id, fecha, idPersona, cuerpo.motivo?.trim() || null, transaccion.id_transaccion],
          );
        });
        await numerarAsientos(manager);
      },
      version,
    );
  }

  rechazar(sesion: SesionCobros, id: string, cuerpo: RechazarCastigoDto, solicitud: SolicitudIdempotente) {
    return this.resolver('rechazar', sesion, id, cuerpo, solicitud, async (manager) => {
      await manager.query(
        `UPDATE contabilidad.castigo_deuda SET estado = 'RECHAZADO', resuelto_por = $2, resuelto_en = now(), resuelto_motivo = $3,
                id_usuario_modificacion = $2 WHERE id_castigo = $1`,
        [id, sesion.idPersona, cuerpo.motivo?.trim() || null],
      );
    });
  }

  // ── Lo que pide el proceso contable ─────────────────────────────────────────────────────

  async bloquear(manager: EntityManager, id: string): Promise<CastigoFila> {
    await bloquearAlumnos(manager, [(await this.lectura.fila(manager, id)).alumno.id]);
    await manager.query(`SELECT 1 FROM contabilidad.castigo_deuda WHERE id_castigo = $1 FOR UPDATE`, [id]);
    return this.lectura.fila(manager, id);
  }

  /** Antes de revertir su asiento: si el alumno ya pagó una parte, primero se anula ese cobro. */
  async antesDeRevertir(manager: EntityManager, id: string, idPersona?: string): Promise<void> {
    const fila = await this.bloquear(manager, id);
    exigirNoSerAlumno(idPersona, [fila.alumno.id]);
    if (fila.propuesto_por.id === idPersona) throw esSuyo(`Tú propusiste el castigo ${fila.numero}`);
    if (!aCentavos(fila.recuperado)) return;
    throw conflicto(
      'CASTIGO_CON_COBROS',
      `De ${fila.numero} ya se cobraron Bs ${fila.recuperado}. Anula primero esos cobros.`,
    );
  }

  async marcarAnulado(manager: EntityManager, id: string, motivo: string, idPersona: string): Promise<void> {
    await manager.query(
      `UPDATE contabilidad.castigo_deuda SET estado = 'ANULADO', motivo_anulacion = left($2, 200), id_usuario_modificacion = $3 WHERE id_castigo = $1`,
      [id, motivo, idPersona],
    );
  }

  private resolver(
    operacion: string,
    sesion: SesionCobros,
    id: string,
    cuerpo: object,
    solicitud: SolicitudIdempotente,
    trabajo: (manager: EntityManager, fila: CastigoFila) => Promise<void>,
    version?: number,
  ) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar(`castigo.${operacion}`, solicitud, { id, ...cuerpo }, async (manager) => {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const fila = await this.bloquear(manager, id);
      if (version !== undefined && fila.version_fila !== version) {
        throw versionDeFila(await this.lectura.vista(manager, sesion, id));
      }
      if (fila.estado !== 'PROPUESTO') {
        throw conflicto('TRANSICION_NO_PERMITIDA', `El castigo ${fila.numero} ya no está propuesto.`);
      }
      exigirNoSerAlumno(sesion.idPersona, [fila.alumno.id]);
      if (fila.propuesto_por.id === sesion.idPersona) {
        throw separacion('Tú propusiste este castigo: tiene que resolverlo otra persona.');
      }
      await trabajo(manager, fila);
      return this.lectura.vista(manager, sesion, id);
    });
  }

  /** Solo se castiga lo que de verdad falta: ni lo pagado ni lo que ya se cobró y espera el check. */
  private async exigirLibres(
    manager: EntityManager,
    alumno: string,
    partidas: Array<{ id_partida: string; importe: string }>,
  ): Promise<void> {
    await exigirSinSaldoLibre(manager, alumno, await hoyDe(manager));
    const libres = (await manager.query(
      `SELECT id_partida::text AS id, GREATEST(saldo - contabilidad.fn_apartado_partida(id_partida), 0)::numeric(12,2)::text AS libre
         FROM contabilidad.partida_abierta
        WHERE id_partida = ANY ($1::bigint[]) AND id_estudiante = $2 AND entidad_tipo = 'ESTUDIANTE_CXC' AND importe > 0`,
      [partidas.map(({ id_partida }) => id_partida), alumno],
    )) as Array<{ id: string; libre: string }>;
    partidas.forEach(({ id_partida, importe }, index) => {
      const partida = libres.find(({ id }) => id === id_partida);
      if (!partida) {
        throw regla('REFERENCIA_INEXISTENTE', 'id_partida', 'Esa deuda no es de este alumno.', index);
      }
      if (aCentavos(importe) && aCentavos(importe) <= aCentavos(partida.libre)) return;
      throw regla('CASTIGO_MAYOR_A_LA_DEUDA', 'importe', `De esa deuda quedan Bs ${partida.libre} por cobrar.`, index, {
        saldo: partida.libre,
      });
    });
  }
}
