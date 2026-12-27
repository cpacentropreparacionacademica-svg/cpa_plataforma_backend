import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { conflicto, falta, noEncontrado, regla } from '../agenda.errores';
import type {
  BloqueoAgendaDto,
  DisponibilidadAgendaDto,
  DisponibilidadTutorDto,
  FeriadoDto,
  TramoDto,
} from '../dto/disponibilidad.dto';
import { DataSource } from 'typeorm';
import { esFechaValida } from '../../../common/utils/fecha-negocio.util';
import { diasEntre, sumarDias } from '../dominio/fechas';
import { MINUTO } from './agenda-consulta.service';
import { ClasesEnRangoService } from './clases-en-rango.service';
import { MotorAgendaService } from './motor-agenda.service';
import { PedidoService } from './pedido.service';
import type { Db, SesionAgenda } from './sesion-agenda.service';

const MAXIMO_DIAS_BLOQUEO = 370;

/** Horario semanal del tutor, bloqueos y feriados. */
@Injectable()
export class DisponibilidadService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly pedidos: PedidoService,
    private readonly clases: ClasesEnRangoService,
  ) {}

  async ver(sesion: SesionAgenda, idTutor: string | undefined, db: Db = this.dataSource) {
    const id = sesion.soloLoMio ? sesion.idTutor : idTutor;
    if (!id || !/^[1-9]\d{0,17}$/.test(id)) throw falta('id_tutor', 'Elige el tutor.');
    const [fila] = (await db.query(
      `SELECT k.id_tutor::text, k.version_disponibilidad AS version,
              COALESCE(json_agg(json_build_object('dia', d.dia, 'hora_inicio', to_char(d.hora_inicio, 'HH24:MI'),
                'hora_fin', to_char(d.hora_fin, 'HH24:MI')) ORDER BY d.dia, d.hora_inicio) FILTER (WHERE d.dia IS NOT NULL), '[]') AS tramos
         FROM servicios_educativos.agenda_calendario k
         LEFT JOIN servicios_educativos.tutor_disponibilidad d ON d.id_tutor = k.id_tutor
        WHERE k.id_tutor = $1 GROUP BY k.id_tutor, k.version_disponibilidad`,
      [id],
    )) as Array<{ id_tutor: string; version: number; tramos: TramoDto[] }>;
    if (!fila) throw noEncontrado('No se encontró el tutor.');
    return fila;
  }

  /** Reemplaza el horario completo. No toca las clases ya agendadas. */
  guardar(
    sesion: SesionAgenda,
    cuerpo: DisponibilidadTutorDto & Partial<Pick<DisponibilidadAgendaDto, 'id_tutor'>>,
    solicitud: SolicitudIdempotente,
  ) {
    return this.motor.ejecutar(sesion, 'disponibilidad', solicitud, { ...cuerpo }, async ({ manager }) => {
      const actual = await this.ver(sesion, cuerpo.id_tutor, manager);
      if (actual.version !== cuerpo.version) {
        throw conflicto('VERSION_DESACTUALIZADA', 'Otra persona cambió este horario. Revísalo y vuelve a intentarlo.', {
          actual,
        });
      }
      this.exigirTramos(cuerpo.tramos);
      await manager.query(`DELETE FROM servicios_educativos.tutor_disponibilidad WHERE id_tutor = $1`, [
        actual.id_tutor,
      ]);
      await manager.query(
        `INSERT INTO servicios_educativos.tutor_disponibilidad (id_tutor, dia, hora_inicio, hora_fin, id_usuario_creador)
         SELECT $1, dia, hora_inicio, hora_fin, $3
           FROM jsonb_to_recordset($2::jsonb) AS x(dia smallint, hora_inicio time, hora_fin time)`,
        [actual.id_tutor, JSON.stringify(cuerpo.tramos), sesion.idPersona],
      );
      await manager.query(
        `UPDATE servicios_educativos.agenda_calendario SET version_disponibilidad = version_disponibilidad + 1 WHERE id_tutor = $1`,
        [actual.id_tutor],
      );
      return this.ver(sesion, actual.id_tutor, manager);
    });
  }

  /** Puede ponerse sobre clases ya agendadas: no las cancela, dice cuántas hay que mover. */
  bloquear(sesion: SesionAgenda, cuerpo: BloqueoAgendaDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'bloquear', solicitud, { ...cuerpo }, async ({ manager }) => {
      const { tipo, id_recurso, desde, hasta, motivo } = cuerpo;
      for (const [field, valor] of Object.entries({ desde, hasta })) {
        if (!esFechaValida(valor.slice(0, 10))) throw regla('FECHA_INVALIDA', field, 'Esa fecha no existe.');
      }
      if (hasta <= desde) throw regla('REGLA_NO_CUMPLIDA', 'hasta', 'El bloqueo termina antes de empezar.');
      if (diasEntre(desde.slice(0, 10), hasta.slice(0, 10)) > MAXIMO_DIAS_BLOQUEO) {
        throw regla('REGLA_NO_CUMPLIDA', 'hasta', `Un bloqueo dura como máximo ${MAXIMO_DIAS_BLOQUEO} días.`);
      }
      const esTutor = tipo === 'TUTOR';
      await this.pedidos.referencias(manager, sesion, esTutor ? { tutores: [id_recurso] } : { aula: id_recurso });
      const [bloqueo] = (await manager.query(
        `WITH nuevo AS (
           INSERT INTO servicios_educativos.bloqueo_agenda (id_tutor, id_aula, inicio, fin, motivo, id_usuario_creador)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *)
         SELECT b.id_bloqueo::text AS id, $7::text AS tipo, COALESCE(b.id_tutor, b.id_aula)::text AS id_recurso,
                COALESCE(e.nombre, CONCAT_WS(' ', p.nombres, p.apellidos)) AS nombre,
                ${MINUTO('b.inicio')} AS desde, ${MINUTO('b.fin')} AS hasta, b.motivo
           FROM nuevo b LEFT JOIN infraestructura.espacio e ON e.id_espacio = b.id_aula
           LEFT JOIN persona.persona_tutor t ON t.id_tutor = b.id_tutor LEFT JOIN persona.persona p USING (id_persona)`,
        [esTutor ? id_recurso : null, esTutor ? null : id_recurso, desde, hasta, motivo, sesion.idPersona, tipo],
      )) as Array<Record<string, unknown>>;
      const [{ clases_afectadas }] = (await manager.query(
        `SELECT COUNT(*)::int AS clases_afectadas FROM servicios_educativos.agenda_ocupacion o
          WHERE o.tipo = $1 AND o.id_recurso = $2 AND o.periodo && tsrange($3, $4)
            AND (o.origen = 'CURSO' OR EXISTS (SELECT 1 FROM servicios_educativos.cita c
                                                WHERE c.id_cita = o.id_origen AND c.estado = 'PROGRAMADA'))`,
        [tipo, id_recurso, desde, hasta],
      )) as Array<{ clases_afectadas: number }>;
      const clases = await this.clases.leer(manager, { desde, hasta, recurso: { tipo, id: id_recurso } });
      return { bloqueo, clases_afectadas, clases };
    });
  }

  quitarBloqueo(sesion: SesionAgenda, id: string, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'quitar-bloqueo', solicitud, { id }, async ({ manager }) => {
      const quitados = await this.desactivar(
        manager,
        `UPDATE servicios_educativos.bloqueo_agenda SET estado_registro = 'Inactivo', id_usuario_modificacion = $2
          WHERE id_bloqueo = $1 AND LOWER(estado_registro) = 'activo' AND ($3::bigint IS NULL OR id_tutor = $3)
          RETURNING id_bloqueo::text AS id`,
        [id, sesion.idPersona, sesion.soloLoMio ? sesion.idTutor : null],
      );
      if (!quitados) throw noEncontrado('Ese bloqueo ya no existe.');
      return { id };
    });
  }

  async feriados(anio: string | undefined) {
    if (anio !== undefined && !/^20\d\d$/.test(anio)) throw falta('anio', 'Indica el año con cuatro cifras.');
    return this.dataSource.query(
      `SELECT id_feriado::text AS id, fecha::text, nombre FROM servicios_educativos.feriado
        WHERE LOWER(estado_registro) = 'activo' AND ($1::int IS NULL OR EXTRACT(YEAR FROM fecha) = $1) ORDER BY fecha`,
      [anio ?? null],
    ) as Promise<Array<{ id: string; fecha: string; nombre: string }>>;
  }

  registrarFeriado(sesion: SesionAgenda, { fecha, nombre }: FeriadoDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'feriado', solicitud, { fecha, nombre }, async ({ manager, hoy }) => {
      this.pedidos.fechaReal(fecha, 'fecha', hoy);
      const [feriado] = (await manager.query(
        `INSERT INTO servicios_educativos.feriado (fecha, nombre, id_usuario_creador) VALUES ($1, $2, $3)
         RETURNING id_feriado::text AS id, fecha::text, nombre`,
        [fecha, nombre, sesion.idPersona],
      )) as Array<Record<string, unknown>>;
      // No las cancela: dice cuáles caen ese día. Se cancelan juntas en «suspensiones».
      const clases = await this.clases.leer(manager, { desde: fecha, hasta: sumarDias(fecha, 1) });
      return { ...feriado, clases };
    });
  }

  quitarFeriado(sesion: SesionAgenda, id: string, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'quitar-feriado', solicitud, { id }, async ({ manager }) => {
      const quitados = await this.desactivar(
        manager,
        `UPDATE servicios_educativos.feriado SET estado_registro = 'Inactivo', id_usuario_modificacion = $2
          WHERE id_feriado = $1 AND LOWER(estado_registro) = 'activo' RETURNING id_feriado::text AS id`,
        [id, sesion.idPersona],
      );
      if (!quitados) throw noEncontrado('Ese feriado ya no existe.');
      return { id };
    });
  }

  private async desactivar(manager: Db, sql: string, valores: unknown[]): Promise<number> {
    if (!/^[1-9]\d{0,17}$/.test(String(valores[0]))) return 0;
    const [, cuantos] = (await manager.query(sql, valores)) as [unknown[], number];
    return cuantos;
  }

  private exigirTramos(tramos: TramoDto[]): void {
    tramos.forEach((tramo, index) => {
      if (tramo.hora_fin <= tramo.hora_inicio) {
        throw regla('REGLA_NO_CUMPLIDA', 'hora_fin', 'El tramo termina antes de empezar.', index);
      }
      const seCruza = tramos.some(
        (otro, i) =>
          i < index && otro.dia === tramo.dia && otro.hora_inicio < tramo.hora_fin && tramo.hora_inicio < otro.hora_fin,
      );
      if (seCruza) throw regla('TRAMOS_SE_CRUZAN', 'tramos', 'Dos tramos del mismo día se cruzan.', index);
    });
  }
}
