import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { CABECERA_IDEMPOTENCIA } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { conflicto, falta, noEncontrado, sinTransicion, versionVieja } from '../agenda.errores';
import type { EstadoCita } from '../dominio/tipos';
import { HERMANAS } from './agenda-consulta.service';
import { AHORA, CitasLectura } from './citas.lectura';
import { CitaFila, CitasRepository } from './citas.repository';
import type { SesionAgenda } from './sesion-agenda.service';

/** Una escritura en curso: con el turno tomado y una sola hora para todo lo que haga. */
export interface Turno {
  manager: EntityManager;
  sesion: SesionAgenda;
  /** Hora de pared del servidor en La Paz, `YYYY-MM-DDTHH:mm:ss`. */
  ahora: string;
  hoy: string;
}

export interface Operacion {
  id: string | null;
  deshacer_hasta: string | null;
}

/**
 * Toda escritura de la agenda pasa por aquí: una transacción, idempotencia y el turno.
 *
 * El turno se toma antes de leer nada, así lo que se comprueba sigue siendo cierto al guardar.
 * Es también el primer bloqueo de la transacción: dos series que se cruzan esperan una a la
 * otra en vez de interbloquearse.
 */
@Injectable()
export class MotorAgendaService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly repositorio: CitasRepository,
    private readonly lectura: CitasLectura,
  ) {}

  ejecutar<T>(
    sesion: SesionAgenda,
    operacion: string,
    solicitud: SolicitudIdempotente,
    contenido: Record<string, unknown>,
    trabajo: (turno: Turno) => Promise<T>,
  ): Promise<T> {
    const huella = { ...contenido, soloLoMio: sesion.soloLoMio };
    return this.idempotencia.ejecutar(`agenda.${operacion}`, solicitud, huella, async (manager) => {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      // Al correr una serie, una clase pasa por el lugar que otra todavía no dejó.
      await manager.query(`SET CONSTRAINTS servicios_educativos.ex_agenda_ocupacion DEFERRED`);
      const [{ ahora }] = (await manager.query(
        `SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`,
      )) as Array<{ ahora: string }>;
      const resultado = await trabajo({ manager, sesion, ahora, hoy: ahora.slice(0, 10) });
      await manager.query(`SET CONSTRAINTS servicios_educativos.ex_agenda_ocupacion IMMEDIATE`);
      return resultado;
    });
  }

  /** Para lo que mueve dinero u horas reales: el celular debe poder reintentar sin duplicar. */
  exigirClave(solicitud: SolicitudIdempotente): void {
    if (!solicitud.clave) {
      throw falta(CABECERA_IDEMPOTENCIA, `Falta la cabecera ${CABECERA_IDEMPOTENCIA}: evita registrar dos veces.`);
    }
  }

  /** La cita que se va a cambiar: visible para esta sesión, en la versión que veía y en ese estado. */
  async tomar(turno: Turno, id: string, version: number, estados: EstadoCita[], mensaje: string): Promise<CitaFila> {
    const { manager, sesion } = turno;
    const cita = await this.repositorio.una(manager, sesion, id);
    if (!cita) throw noEncontrado();
    if (cita.version !== version) throw versionVieja(await this.lectura.una(manager, sesion, id));
    if (!estados.includes(cita.estado)) throw sinTransicion(mensaje);
    if (sesion.soloLoMio && cita.estado === 'PROGRAMADA' && cita.inicio.slice(0, 10) < turno.hoy) {
      throw conflicto('FECHA_PASADA', 'Esta clase es de otro día. Pide a coordinación que la registre o la cancele.');
    }
    return cita;
  }

  /** Como está ahora, sin exigir versión ni estado. */
  leer({ manager, sesion }: Turno, id: string): Promise<CitaFila | undefined> {
    return this.repositorio.una(manager, sesion, id);
  }

  vista({ manager, sesion }: Turno, id: string) {
    return this.lectura.una(manager, sesion, id);
  }

  /** Lo que devuelve todo cambio: las citas tocadas y las de su serie, cuyos totales cambian. */
  async respuesta(turno: Turno, operacion: Operacion, ids: string[], series: Array<string | null>) {
    const citas = await this.lectura.leer(
      turno.manager,
      turno.sesion,
      `c.id_cita = ANY ($1::bigint[]) OR ${HERMANAS('$2')}`,
      [ids, series.filter(Boolean)],
    );
    const visibles = new Set(citas.map(({ id_cita }) => id_cita));
    return { operacion, citas, retiradas: ids.filter((id) => !visibles.has(id)) };
  }
}
