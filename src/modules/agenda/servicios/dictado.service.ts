import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { Reglas } from '../dominio/tipos';
import { conflicto, falta, regla, sinTransicion } from '../agenda.errores';
import { aCentavos } from '../dominio/dinero';
import { sumarMinutos } from '../dominio/fechas';
import type { AlumnoCierreDto, IniciarAgendaDto, NadieVinoAgendaDto } from '../dto/dictado.dto';
import { UnionCobro } from '../union-cobro';
import { pagoPorCargo } from './cancelar-citas.service';
import { presentes } from './cita-plan';
import { AHORA } from './citas.lectura';
import type { CitaFila } from './citas.repository';
import { finValido } from './hora-fin.service';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import { ReglasService } from './reglas.service';
import { autorDe, SesionAgenda, SISTEMA } from './sesion-agenda.service';

/** `motivo_en_lugar` solo llega por la puerta de coordinación. */
export type EnLugar<T> = Omit<T, 'motivo_en_lugar'> & { motivo_en_lugar?: string };

const hora = (momento: string) => momento.slice(11, 16);

/** Iniciar una clase y dejar constancia de que nadie vino. */
@Injectable()
export class DictadoService {
  constructor(
    private readonly motor: MotorAgendaService,
    private readonly reglas: ReglasService,
    private readonly union: UnionCobro,
  ) {}

  iniciar(sesion: SesionAgenda, id: string, cuerpo: EnLugar<IniciarAgendaDto>, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'iniciar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager, ahora, hoy } = turno;
      const actual = await this.motor.leer(turno, id);
      // El reloj la inició mientras se tocaba el botón: lo que se pedía ya está hecho.
      if (actual?.estado === 'EN_CURSO' && actual.iniciada_sola && actual.version === cuerpo.version + 1) {
        return this.motor.vista(turno, id);
      }
      const mensaje = 'Esta clase ya se inició o ya no está programada.';
      const cita = await this.motor.tomar(turno, id, cuerpo.version, ['PROGRAMADA'], mensaje);
      const { minutos_antes_iniciar: antes } = await this.reglas.vigente(manager, cita.inicio.slice(0, 10));
      const desde = sumarMinutos(cita.inicio, -antes);
      if (ahora < desde) {
        throw conflicto(
          'AUN_NO_SE_PUEDE_INICIAR',
          `Podrás iniciarla desde las ${hora(desde)}, ${antes} minutos antes.`,
        );
      }
      if (ahora >= cita.fin) {
        throw conflicto('FECHA_PASADA', 'La hora de esta clase ya terminó. Coordinación la registra como dictada.');
      }
      // El día en que empieza de verdad: puede ser el anterior si la clase es a medianoche.
      await this.exigirPeriodoAbierto(turno, hoy);
      if (await this.tieneOtraAbierta(turno, cita.id_tutor)) {
        throw conflicto(
          'OTRA_CLASE_EN_CURSO',
          'Hay otra clase en curso con este tutor. Ciérrala antes de iniciar esta.',
        );
      }
      await this.ponerEnCurso(turno, cita, (await this.retomada(turno, id)) ?? ahora, cuerpo.motivo_en_lugar ?? null);
      return this.motor.vista(turno, id);
    });
  }

  /**
   * La inicia el reloj, a su hora programada y sin atribuirla a nadie. Todo se vuelve a comprobar con
   * el turno tomado: si el tutor la inició, se movió o se canceló en este instante, no hace nada.
   */
  iniciarSola(id: string): Promise<boolean> {
    return this.motor.ejecutar(SISTEMA, 'iniciar-sola', {}, { id }, async (turno) => {
      const cita = await this.motor.leer(turno, id);
      if (cita?.estado !== 'PROGRAMADA' || turno.ahora < cita.inicio || turno.ahora >= cita.fin) return false;
      if (!presentes(cita).length || (await this.tieneOtraAbierta(turno, cita.id_tutor))) return false;
      await this.exigirPeriodoAbierto(turno, cita.inicio.slice(0, 10));
      await this.ponerEnCurso(turno, cita, await this.desdeCuando(turno, cita), null);
      return true;
    });
  }

  nadieVino(sesion: SesionAgenda, id: string, cuerpo: EnLugar<NadieVinoAgendaDto>, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'nadie-vino', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager, ahora, hoy } = turno;
      const mensaje = 'Solo se marca en una clase que nadie inició.';
      const cita = await this.motor.tomar(turno, id, cuerpo.version, ['PROGRAMADA', 'EN_CURSO'], mensaje);
      if (cita.estado === 'EN_CURSO' && !cita.iniciada_sola && sesion.soloLoMio) throw sinTransicion(mensaje);
      const fecha = cita.inicio.slice(0, 10);
      const reglas = await this.reglas.vigente(manager, fecha);
      this.exigirEspera(ahora, cita, reglas);
      if (sesion.soloLoMio && hoy !== fecha) {
        throw conflicto('FECHA_PASADA', 'Esta clase es de otro día. Pide a coordinación que la registre.');
      }
      await this.exigirPeriodoAbierto(turno, fecha);
      if (hoy !== fecha && !cuerpo.atraso_motivo) {
        throw falta('atraso_motivo', 'Esta clase es de otro día: escribe por qué se registra tarde.');
      }
      await manager.query(
        `UPDATE servicios_educativos.cita_estudiante
            SET estado = 'FALTO', cargo = precio_si_falta, id_usuario_modificacion = $2 WHERE id_cita = $1 AND estado <> 'RETIRADO'`,
        [id, sesion.idPersona],
      );
      if (cita.id_clase) {
        const llegada = await this.horaDeLlegada(turno, cita.id_clase);
        const fin = finValido(llegada, ahora < cita.fin ? ahora : cita.fin);
        await this.dejarSinClase(turno, cita, fin, cuerpo.motivo_en_lugar);
      } else {
        await manager.query(
          `UPDATE servicios_educativos.cita
              SET estado = 'NO_ASISTIO', numero = COALESCE(numero, infraestructura.fn_siguiente_numero('CL', inicio::date)), pago_tutor_cargo = $2,
                  cerrada_por = $3, cerrada_motivo = $4, id_usuario_modificacion = $3
            WHERE id_cita = $1`,
          [id, pagoPorCargo(cita, reglas), sesion.idPersona, cuerpo.motivo_en_lugar ?? null],
        );
      }
      if (hoy !== fecha) await this.marcarAtraso(turno, id, cuerpo.atraso_motivo as string);
      await this.union.registrar(manager, {
        origen: 'FALTA',
        idCita: id,
        idPersona: sesion.idPersona,
        motivoEnLugar: cuerpo.motivo_en_lugar ?? null,
        alumnos: null,
      });
      return this.motor.vista(turno, id);
    });
  }

  /** La clase dictada. Con varios alumnos es una sola: el tutor cobra sus minutos una vez. */
  async crearClase({ manager, sesion }: Turno, cita: CitaFila, desde: string, hasta: string | null): Promise<string> {
    await manager.query(`SELECT set_config('cpa.agenda_motor', 'si', true)`);
    const [{ id_clase }] = (await manager.query(
      `INSERT INTO servicios_educativos.clase_por_hora
         (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamp, CASE WHEN $7::timestamp IS NULL THEN 'ABIERTA' ELSE 'CERRADA' END, $8)
       RETURNING id_clase::text`,
      [
        cita.id_aula,
        presentes(cita)[0],
        cita.id_tutor,
        cita.id_materia_tree,
        cita.motivo,
        desde,
        hasta,
        autorDe(sesion),
      ],
    )) as Array<{ id_clase: string }>;
    await manager.query(`SELECT set_config('cpa.agenda_motor', '', true)`);
    return id_clase;
  }

  private async ponerEnCurso(turno: Turno, cita: CitaFila, desde: string, motivo: string | null): Promise<void> {
    const idClase = await this.crearClase(turno, cita, desde, null);
    const autor = autorDe(turno.sesion);
    await turno.manager.query(
      `UPDATE servicios_educativos.cita
          SET estado = 'EN_CURSO', id_clase = $2, numero = COALESCE(numero, infraestructura.fn_siguiente_numero('CL', $3::timestamp::date)),
              iniciada_por = $4, iniciada_motivo = $5, iniciada_sola = $6, id_usuario_modificacion = $4
        WHERE id_cita = $1`,
      [cita.id_cita, idClase, desde, autor, motivo, autor === null],
    );
  }

  private async tieneOtraAbierta({ manager }: Turno, idTutor: string): Promise<boolean> {
    const abiertas = (await manager.query(
      // La que nadie cerró otro día queda por regularizar: no deja sin trabajar al tutor.
      `SELECT 1 FROM servicios_educativos.clase_por_hora
        WHERE id_tutor = $1 AND estado_operativo = 'ABIERTA'
          AND ${AHORA} <= servicios_educativos.fn_limite_de_la_clase(hora_llegada) LIMIT 1`,
      [idTutor],
    )) as unknown[];
    return abiertas.length > 0;
  }

  /** Coordinación la cambió ya empezada: su tutor la daba, a esta misma hora programada, desde antes. */
  private async retomada({ manager }: Turno, id: string): Promise<string | null> {
    const [fila] = (await manager.query(
      `SELECT x ->> 'llegada' AS llegada FROM servicios_educativos.cita, LATERAL (SELECT inicio_quitado -> id_tutor::text) q (x)
        WHERE id_cita = $1 AND (x ->> 'inicio')::timestamp = inicio`,
      [id],
    )) as Array<{ llegada: string }>;
    return fila?.llegada ?? null;
  }

  /** Su hora programada o, si el tutor salió después de su clase anterior, cuando salió: no cobra dos veces ese rato. */
  private async desdeCuando(turno: Turno, cita: CitaFila): Promise<string> {
    const { manager, ahora } = turno;
    const desde = (await this.retomada(turno, cita.id_cita)) ?? cita.inicio;
    const [{ salida }] = (await manager.query(
      `SELECT to_char(MAX(hora_salida), 'YYYY-MM-DD"T"HH24:MI:SS') AS salida FROM servicios_educativos.clase_por_hora
        WHERE id_tutor = $1 AND hora_llegada >= $2::timestamp::date - 1 AND hora_salida > $2::timestamp AND hora_salida <= $3::timestamp
          AND estado_operativo <> 'ANULADA' AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo'`,
      [cita.id_tutor, desde, ahora],
    )) as Array<{ salida: string | null }>;
    return salida ?? desde;
  }

  private async horaDeLlegada({ manager }: Turno, idClase: string): Promise<string> {
    const [{ llegada }] = (await manager.query(
      `SELECT to_char(hora_llegada, 'YYYY-MM-DD"T"HH24:MI:SS') AS llegada FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`,
      [idClase],
    )) as Array<{ llegada: string }>;
    return llegada;
  }

  /** ATRASADA: se registró cuando ya había pasado. Si ya tenía la marca, queda la primera. */
  async marcarAtraso({ manager, sesion }: Turno, id: string, motivo: string | undefined): Promise<void> {
    await manager.query(
      `UPDATE servicios_educativos.cita
          SET atraso_motivo = $2, atraso_por = $3, atraso_registrado = ${AHORA} AT TIME ZONE 'America/La_Paz'
        WHERE id_cita = $1 AND atraso_registrado IS NULL`,
      [id, motivo, sesion.idPersona],
    );
  }

  exigirEspera(ahora: string, cita: CitaFila, { minutos_espera_falta }: Reglas): void {
    const desde = sumarMinutos(cita.inicio, minutos_espera_falta);
    if (ahora >= desde) return;
    throw conflicto('AUN_NO_SE_PUEDE_MARCAR', `Espera a los alumnos hasta las ${hora(desde)} antes de marcarlo.`);
  }

  /**
   * Se inició pero no vino nadie: vale lo mismo que «nadie vino». La clase queda anulada para
   * que el tutor cobre su porcentaje y no, además, los minutos.
   */
  async dejarSinClase(
    { manager, sesion }: Turno,
    cita: CitaFila,
    fin: string,
    motivo: string | undefined,
  ): Promise<void> {
    const reglas = await this.reglas.vigente(manager, cita.inicio.slice(0, 10));
    await manager.query(
      `UPDATE servicios_educativos.cita
          SET estado = 'NO_ASISTIO', id_clase = NULL, pago_tutor_cargo = $2, fin_sin_confirmar = false,
              cerrada_por = $3, cerrada_motivo = $4, id_usuario_modificacion = $3 WHERE id_cita = $1`,
      [cita.id_cita, pagoPorCargo(cita, reglas), sesion.idPersona, motivo ?? null],
    );
    if (!cita.id_clase) return;
    await manager.query(`SELECT set_config('cpa.agenda_motor', 'si', true)`);
    await manager.query(
      `UPDATE servicios_educativos.clase_por_hora 
          SET estado_operativo = 'ANULADA', hora_salida = COALESCE(hora_salida, $3), id_usuario_modificacion = $2 WHERE id_clase = $1`,
      [cita.id_clase, sesion.idPersona, fin],
    );
    await manager.query(`SELECT set_config('cpa.agenda_motor', '', true)`);
  }

  /** También el mismo día: contabilidad pudo cerrar el mes antes de la última clase. */
  async exigirPeriodoAbierto({ manager }: Turno, fecha: string): Promise<void> {
    await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fecha]);
  }

  /** Exactamente los alumnos de la clase. El cuadre del dinero lo comprueba la declaración. */
  exigirAlumnos(cita: CitaFila, alumnos: AlumnoCierreDto[]): void {
    const suyos = new Set(presentes(cita));
    alumnos.forEach(({ id, qr, referencia_qr }, index) => {
      if (!suyos.delete(id)) {
        throw regla('REFERENCIA_INEXISTENTE', 'alumnos', 'Uno de los alumnos no está en la clase o se repite.', index);
      }
      if (aCentavos(qr) > 0 && !referencia_qr?.trim()) {
        throw falta('referencia_qr', 'Escribe la referencia del pago por QR.', index);
      }
    });
    if (suyos.size) throw falta('alumnos', 'Falta indicar qué pasó con uno de los alumnos de la clase.');
    if (!cita.id_clase && cita.estado !== 'PROGRAMADA' && cita.numero && alumnos.some((alumno) => !alumno.falta)) {
      throw sinTransicion('Esta clase no se dictó: todos los alumnos faltaron.');
    }
  }
}
