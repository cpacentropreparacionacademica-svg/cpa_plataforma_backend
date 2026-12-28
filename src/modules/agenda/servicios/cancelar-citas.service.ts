import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { regla } from '../agenda.errores';
import { aCentavos, aImporte, porcentajeDe, porTiempo } from '../dominio/dinero';
import { aMinutos, minutosEntre } from '../dominio/fechas';
import type { Plan, Reglas } from '../dominio/tipos';
import type { CancelarCitaDto, ReprogramarCitaAgendaDto } from '../dto/citas.dto';
import { UnionCobro } from '../union-cobro';
import { AvisosTutorService } from './avisos-tutor.service';
import { CambiarCitasService } from './cambiar-citas.service';
import {
  alumnoNuevo,
  cambiaPago,
  cambiaPrecio,
  columnasDe,
  ladoDe,
  planDe,
  presentes,
  rebajaDe,
  SIN_NOVEDAD,
} from './cita-plan';
import { CitaFila, CitasRepository } from './citas.repository';
import { InicioAutomaticoService } from './inicio-automatico.service';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import { OcupacionService } from './ocupacion.service';
import { OperacionesService } from './operaciones.service';
import { PedidoService } from './pedido.service';
import { PreciosService } from './precios.service';
import { ReglasService } from './reglas.service';
import type { SesionAgenda } from './sesion-agenda.service';

/** Lo que corresponde al tutor por una falta o una cancelación tardía, por el tiempo programado. */
export const pagoPorCargo = (cita: CitaFila, reglas: Reglas): string =>
  aImporte(
    porcentajeDe(porTiempo(cita.tarifa_tutor_hora, minutosEntre(cita.inicio, cita.fin)), reglas.porcentaje_pago_tardio),
  );

@Injectable()
export class CancelarCitasService {
  constructor(
    private readonly motor: MotorAgendaService,
    private readonly repositorio: CitasRepository,
    private readonly cambios: CambiarCitasService,
    private readonly ocupacion: OcupacionService,
    private readonly pedidos: PedidoService,
    private readonly precios: PreciosService,
    private readonly reglas: ReglasService,
    private readonly operaciones: OperacionesService,
    private readonly union: UnionCobro,
    private readonly inicio: InicioAutomaticoService,
    private readonly avisos: AvisosTutorService,
  ) {}

  cancelar(sesion: SesionAgenda, id: string, cuerpo: CancelarCitaDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'cancelar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager, ahora } = turno;
      const mensaje = 'Solo se cancela una clase programada.';
      const tocada = await this.inicio.tomar(turno, id, cuerpo.version, mensaje);
      const motivo = await this.motivo(turno, cuerpo.motivo);
      const citas = await this.cambios.alcanzadas(turno, tocada, cuerpo.alcance);
      const reglas = await this.reglas.porFecha(
        manager,
        citas.map(({ inicio }) => inicio.slice(0, 10)),
      );

      const despues = citas.map((cita): CitaFila => {
        const suyas = reglas.get(cita.inicio.slice(0, 10)) as Reglas;
        const tarde = motivo.aplica_cargo && minutosEntre(ahora, cita.inicio) < suyas.horas_aviso_cancelacion * 60;
        return {
          ...cita,
          estado: 'CANCELADA',
          cancelacion_motivo: motivo.codigo,
          cancelacion_detalle: cuerpo.detalle ?? null,
          cancelacion_fuera_de_plazo: tarde,
          pago_tutor_cargo: tarde ? pagoPorCargo(cita, suyas) : null,
          alumnos: cita.alumnos.map((alumno) =>
            tarde && alumno.estado !== 'RETIRADO' ? { ...alumno, cargo: alumno.precio_si_falta } : alumno,
          ),
        };
      });
      const tardias = despues.filter((cita) => cita.cancelacion_fuera_de_plazo);
      for (const { inicio } of tardias) {
        await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [inicio.slice(0, 10)]);
      }
      const anticipos = await this.union.anticipos(
        manager,
        tardias.flatMap(({ id_cita: idCita, inicio, alumnos }) =>
          alumnos.map(({ id_estudiante: idEstudiante }) => ({ idCita, idEstudiante, fecha: inicio.slice(0, 10) })),
        ),
      );
      if (tardias.length) await this.repositorio.guardarAlumnos(manager, sesion.idPersona, tardias);
      await this.repositorio.guardar(manager, sesion.idPersona, despues);
      for (const { id_cita } of tardias) {
        await this.union.registrar(manager, {
          origen: 'CANCELACION_TARDIA',
          idCita: id_cita,
          idPersona: sesion.idPersona,
          motivoEnLugar: null,
          alumnos: null,
          anticipos,
        });
      }
      const operacion = await this.operaciones.anotar(
        turno,
        'CANCELAR',
        citas.map((antes) => ({ id: antes.id_cita, antes })),
      );
      await this.avisos.avisarCancelacion(turno, { CITA: citas.map(ladoDe) });
      const ids = citas.map(({ id_cita }) => id_cita);
      return this.motor.respuesta(turno, operacion, ids, [tocada.id_serie]);
    });
  }

  /**
   * Deja la original como REPROGRAMADA y crea otra que la recuerda. Es para dejar constancia de
   * que la clase se pasó a otro día; mover una cita en el calendario es `cambiar`.
   */
  reprogramar(sesion: SesionAgenda, id: string, cuerpo: ReprogramarCitaAgendaDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'reprogramar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager, hoy, ahora } = turno;
      const mensaje = 'Solo se reprograma una clase programada.';
      const antes = await this.inicio.tomar(turno, id, cuerpo.version, mensaje);
      const plan: Plan = {
        ...planDe(antes),
        fecha: this.pedidos.fechaReal(cuerpo.fecha, 'fecha', hoy),
        inicio: aMinutos(cuerpo.hora_inicio),
        fin: aMinutos(cuerpo.hora_fin),
        idTutor: cuerpo.id_tutor ?? antes.id_tutor,
        idAula: cuerpo.id_aula ?? antes.id_aula,
      };
      const reglas = await this.reglas.porFecha(manager, [plan.fecha]);
      const suyas = reglas.get(plan.fecha) as Reglas;
      this.pedidos.horario(plan, suyas);
      await this.pedidos.referencias(manager, sesion, { tutores: [plan.idTutor], aula: plan.idAula });
      await this.ocupacion.exigirLibre(manager, sesion, [plan], {
        ahora,
        permitePasado: false,
        ignorar: [id],
        cierre: suyas.hora_cierre,
      });
      const recalcula = cambiaPrecio({ previo: planDe(antes), plan }, (a, b) => a === b);
      const precio = await this.precios.calcular(manager, [plan], reglas);
      const alumnos = presentes(antes).map((idAlumno) => {
        const actual = antes.alumnos.find(({ id_estudiante }) => id_estudiante === idAlumno);
        if (actual && !recalcula) return { ...actual, estado: 'PROGRAMADO' as const };
        const nuevo = alumnoNuevo(idAlumno, this.precios.exigir(precio(plan, idAlumno), plan));
        if (aCentavos(actual?.descuento_monto) > aCentavos(nuevo.precio)) {
          throw regla(
            'DESCUENTO_MAYOR_AL_PRECIO',
            'hora_fin',
            'El descuento autorizado sería mayor que el nuevo precio.',
          );
        }
        return { ...nuevo, ...rebajaDe(actual) };
      });

      const pago = await this.precios.pagos(manager, [plan]);
      const original: CitaFila = { ...antes, estado: 'REPROGRAMADA', reprogramacion_motivo: cuerpo.motivo };
      await this.repositorio.guardar(manager, sesion.idPersona, [original]);
      const [nueva] = await this.repositorio.crear(manager, sesion.idPersona, [
        {
          ...SIN_NOVEDAD,
          ...columnasDe(plan),
          id_serie: null,
          motivo: antes.motivo,
          nota: antes.nota,
          tarifa_tutor_hora: cambiaPago({ previo: planDe(antes), plan }) ? pago(plan) : antes.tarifa_tutor_hora,
          id_cita_anterior: id,
          reprogramacion_motivo: cuerpo.motivo,
          alumnos,
        },
      ]);
      const { inicio, fin } = columnasDe(plan);
      const recibe = { id: nueva, tutor: plan.idTutor, inicio, fin };
      await this.avisos.avisar(turno, 'CITA', [{ antes: ladoDe(antes), despues: recibe }]);
      const operacion = await this.operaciones.anotar(turno, 'REPROGRAMAR', [
        { id, antes },
        { id: nueva, antes: null },
      ]);
      return this.motor.respuesta(turno, operacion, [id, nueva], [antes.id_serie]);
    });
  }

  private async motivo({ manager }: Turno, codigo: string): Promise<{ codigo: string; aplica_cargo: boolean }> {
    const [motivo] = (await manager.query(
      `SELECT codigo, aplica_cargo FROM servicios_educativos.motivo_cancelacion
        WHERE codigo = $1 AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo'`,
      [codigo],
    )) as Array<{ codigo: string; aplica_cargo: boolean }>;
    if (motivo) return motivo;
    throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'Elige un motivo de cancelación de la lista.', {
      code: 'OPCION_NO_VALIDA',
      field: 'motivo',
    });
  }
}
