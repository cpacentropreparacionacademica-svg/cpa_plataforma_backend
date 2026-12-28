import { HttpStatus, Injectable } from '@nestjs/common';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { ReglasService } from '../../agenda/servicios/reglas.service';
import { conflicto, exigirNoSerAlumno, hoyDe, separacion, versionDeFila } from '../../cobros/cobros.comun';
import { CobroMatriculaService, CobroVivo } from '../../cobros/matriculas/cobro-matricula.service';
import { ReversionService } from '../../cobros/reversion.service';
import { Cuerpo, PANTALLA_ANTERIOR } from '../dominio/cuerpo';
import { grupoDe } from '../dominio/grupo';
import { Fila, RegistroService, Tarea } from '../registro.service';
import {
  acordar,
  cajaDeQuienCobra,
  escribirAcuerdo,
  leerPago,
  MatriculaFila,
  SIN_ACUERDO,
  tomarMatricula,
} from './acuerdo';
import { cursoAbierto, lugar, nombreDelEstudiante } from './lugar-en-curso';
import { avisosDeHorario } from './otras-clases';
import { suGrupo } from './su-grupo';
import { precioBase } from './proporcional';

const { UNPROCESSABLE_ENTITY } = HttpStatus;
const REVERTIR = 'CONTABILIDAD.TRANSACCION.REVERT';
const ASISTIO = `('Asistió', 'Tardanza', 'En línea')`;

/** Una matrícula y su cobro: se guardan, se corrigen y se anulan juntos. */
@Injectable()
export class MatriculasService {
  constructor(
    private readonly registro: RegistroService,
    private readonly reglas: ReglasService,
    private readonly cobros: CobroMatriculaService,
    private readonly reversion: ReversionService,
  ) {}

  async matricular(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.enTurno('matricula', datos, solicitud, async (tarea, cuerpo) => {
      const { manager, actor } = tarea;
      const idCurso = cuerpo.idObligatorio('id_curso_version', 'Elige el curso.');
      const idEstudiante = cuerpo.idObligatorio('id_estudiante', 'Elige al estudiante.');
      const observaciones = cuerpo.texto('observaciones', 500);
      const hoy = await hoyDe(manager);
      const curso = await cursoAbierto(tarea, cuerpo, idCurso, hoy);
      const estudiante = await nombreDelEstudiante(tarea, cuerpo, idEstudiante);
      const inscritos = await lugar(tarea, cuerpo, {
        idCurso,
        idEstudiante,
        estudiante,
        cupo: Number(curso.cupo),
      });
      const [inscripcion] = (await manager.query(
        `INSERT INTO servicios_educativos.inscripcion_curso
           (id_curso_version, id_estudiante, fecha_inscripcion, observaciones, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id_curso_version, id_estudiante) DO UPDATE
           SET estado = 'ACTIVA', fecha_inscripcion = EXCLUDED.fecha_inscripcion, grupo_desde = NULL, fecha_baja = NULL, motivo_baja = NULL,
               observaciones = COALESCE(EXCLUDED.observaciones, inscripcion_curso.observaciones), estado_registro = 'Activo'
         RETURNING id_inscripcion::text AS id`,
        [idCurso, idEstudiante, hoy, observaciones, actor ?? null],
      )) as Array<{ id: string }>;
      const vivo = await this.cobros.vivo(manager, inscripcion.id);
      if (vivo && !cuerpo.si('reincorporar')) {
        const mensaje = `${estudiante} ya tiene el cobro ${vivo.numero} por este curso. Confirma si vuelve con ese mismo cobro.`;
        throw cuerpo.error('reincorporar', mensaje, 'MATRICULA_CON_COBRO', 409);
      }
      const numero = vivo ? vivo.numero : await this.primerCobro(tarea, cuerpo, inscripcion.id);
      return {
        id_inscripcion: inscripcion.id,
        estudiante,
        curso: curso.nombre,
        grupo: grupoDe(String(curso.nombre), String(curso.nombre_version)),
        precio: curso.precio,
        lugares_libres: Number(curso.cupo) - inscritos - 1,
        numero_declaracion: numero,
        // Tiene otra clase a esa hora: se avisa, por si es un error.
        avisos: await avisosDeHorario(manager, idCurso, idEstudiante),
      };
    });
    return { success: true, message: `${data.estudiante} quedó matriculado en ${data.curso}.`, data };
  }

  /** Las matrículas de antes no se cobran solas: alguien decide, y el cobro lleva la fecha de hoy. */
  async cobrar(id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    return this.sobre('cobrar', id, datos, solicitud, async (tarea, cuerpo, matricula, vivo) => {
      if (vivo) throw conflicto('MATRICULA_CON_COBRO', `Esta matrícula ya tiene el cobro ${vivo.numero}.`);
      const numero = await this.cobroNuevo(tarea, cuerpo, matricula, matricula.fecha_inscripcion);
      return {
        mensaje: numero ? `Se registró el cobro ${numero}.` : 'El curso es gratuito: no hay nada que cobrar.',
        numero,
      };
    });
  }

  async corregir(id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    return this.sobre('corregir', id, datos, solicitud, async (tarea, cuerpo, matricula, vivo) => {
      const cobro = this.conVersion(cuerpo, vivo);
      if (cobro.estado !== 'OBSERVADA') {
        throw conflicto('TRANSICION_NO_PERMITIDA', `El cobro ${cobro.numero} no está observado: no hay qué corregir.`);
      }
      const parte = cuerpo.parte('cobro') ?? cuerpo.falta('cobro', 'Anota cómo paga.');
      // Un curso que se canceló a la mitad: lo que le corresponde es menos, y lo que sobre queda a su favor.
      const curso = { id: matricula.id_curso_version, desde: matricula.fecha_inscripcion };
      const base = await precioBase(tarea.manager, parte, String(matricula.precio), curso);
      const { registro, reglas } = this;
      const acordado = await acordar(registro, reglas, tarea, parte, matricula, base.precio, base.parte);
      const motivo = cuerpo.texto('motivo', 200);
      await this.cobros.corregir(tarea.manager, String(tarea.actor), cobro, acordado, leerPago(parte), motivo);
      return { mensaje: `El cobro ${cobro.numero} volvió a contabilidad.`, numero: cobro.numero };
    });
  }

  /** Equivale a rebajar todo el precio: lo decide quien autoriza rebajas, y nunca quien matriculó. */
  async noCobrar(id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    return this.sobre('sin-cobro', id, datos, solicitud, async (tarea, cuerpo, matricula, vivo) => {
      const motivo = cuerpo.textoObligatorio('motivo', 200, 'Escribe por qué no se cobra.');
      if (vivo) throw conflicto('MATRICULA_CON_COBRO', `Esta matrícula ya tiene el cobro ${vivo.numero}.`);
      exigirNoSerAlumno(tarea.actor, [matricula.id_estudiante]);
      if (matricula.id_usuario_creador === String(tarea.actor))
        throw separacion('Tú hiciste esta matrícula: que no se cobre tiene que decidirlo otra persona.');
      await escribirAcuerdo(tarea.manager, id, {
        ...{ sin_cobro_motivo: motivo, sin_cobro_por: String(tarea.actor), sin_cobro_en: new Date() },
      });
      return { mensaje: 'Quedó anotado que no se cobra.', numero: null };
    });
  }

  async resolverRebaja(id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    return this.sobre('rebaja', id, datos, solicitud, async ({ manager, actor }, cuerpo, matricula, vivo) => {
      const cobro = this.conVersion(cuerpo, vivo);
      const pendiente = aCentavos(matricula.descuento_por_autorizar);
      if (!pendiente || cobro.estado === 'CONFIRMADA')
        throw conflicto('SIN_REBAJA_POR_AUTORIZAR', 'Esta matrícula ya no tiene una rebaja por autorizar.');
      const idPersona = String(actor);
      if ([matricula.descuento_por, matricula.id_estudiante].includes(idPersona))
        throw separacion('Tú diste esta rebaja, o es tuya: tiene que decidirlo otra persona.');
      const aprobada = cuerpo.si('aprobar');
      const motivo = cuerpo.texto('motivo', 200);
      if (!aprobada && !motivo) cuerpo.falta('motivo', 'Escribe por qué no se acepta la rebaja.');
      const queda = aCentavos(matricula.descuento_monto) - (aprobada ? 0 : pendiente);
      await escribirAcuerdo(manager, id, {
        ...{ descuento_por_autorizar: '0', descuento_autorizado: aImporte(queda) },
        ...(queda ? { descuento_monto: aImporte(queda) } : { descuento_monto: null }),
        ...{ descuento_rechazado: aprobada ? null : aImporte(pendiente), descuento_resuelto_por: idPersona },
        ...{ descuento_resuelto_en: new Date(), descuento_resuelto_motivo: motivo },
      });
      await this.cobros.resolverRebaja(manager, cobro, {
        ...{ idEstudiante: matricula.id_estudiante, aprobada, idPersona, motivo },
      });
      return {
        mensaje: aprobada ? 'La rebaja quedó autorizada.' : 'La rebaja pasó a deuda del alumno.',
        numero: cobro.numero,
      };
    });
  }

  /** Nunca debió existir: se deshace su cobro y se devuelve lo que pagó. Nada se borra. */
  async anular(id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    return this.sobre('anular', id, datos, solicitud, async (tarea, cuerpo, matricula, vivo) => {
      const { manager } = tarea;
      const idPersona = String(tarea.actor);
      const motivo = cuerpo.textoObligatorio('motivo', 200, 'Escribe por qué se anula.');
      const [asistio] = (await manager.query(
        `SELECT 1 FROM servicios_educativos.asistencia_clase_curso a JOIN servicios_educativos.clase_curso k USING (id_clase_curso)
          WHERE ${suGrupo('k', '$1', '$2')} AND a.id_estudiante = $2 AND a.estado_asistencia IN ${ASISTIO}
            AND COALESCE(a.estado_registro, true) LIMIT 1`,
        [matricula.id_curso_version, matricula.id_estudiante],
      )) as Fila[];
      if (asistio) {
        const mensaje = `${matricula.estudiante} ya asistió a este curso: dale de baja, que conserva su cobro.`;
        throw conflicto('ALUMNO_YA_ASISTIO', mensaje);
      }
      if (vivo) {
        const caja = cuerpo.parte('caja');
        exigirNoSerAlumno(idPersona, [matricula.id_estudiante]);
        if (vivo.estado === 'CONFIRMADA') {
          if (!(await this.registro.puede(tarea, REVERTIR))) {
            const mensaje = `El cobro ${vivo.numero} ya está en los libros: pide a contabilidad que anule la matrícula.`;
            throw conflicto('COBRO_CONFIRMADO', mensaje, { numero: vivo.numero });
          }
          const fecha = cuerpo.fecha('fecha') ?? undefined;
          await this.reversion.devolverEn(manager, idPersona, vivo.id, { motivo, fecha });
        }
        await this.cobros.retirar(manager, vivo, idPersona, {
          caja: caja && {
            id_cajero: caja.idObligatorio('id_cajero', 'Elige la caja.'),
            id_tienda: caja.idObligatorio('id_tienda', 'Elige la caja.'),
          },
          fuera_de_caja: cuerpo.texto('fuera_de_caja', 200),
          qr_a_favor: cuerpo.si('qr_a_favor'),
        });
      }
      await manager.query(
        `UPDATE servicios_educativos.inscripcion_curso
            SET estado = 'RETIRADA', fecha_baja = $2, motivo_baja = $3, estado_registro = 'Inactivo' WHERE id_inscripcion = $1`,
        [id, await hoyDe(manager), motivo],
      );
      return { mensaje: 'La matrícula quedó anulada.', numero: vivo?.numero ?? null };
    });
  }

  /** La misma anulación, pedida desde la bandeja del contador. */
  async anularDesdeCobro(idDeclaracion: string, datos: unknown, solicitud: SolicitudIdempotente) {
    return this.anular(await this.cobros.matriculaDe(idDeclaracion), datos, solicitud);
  }

  /** Deja el curso: libera su lugar, y lo cobrado y lo que debe siguen igual. */
  async darDeBaja(id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    return this.sobre('baja', id, datos, solicitud, async ({ manager }, cuerpo, matricula, vivo) => {
      const motivo = cuerpo.textoObligatorio('motivo', 200, 'Escribe por qué deja el curso.');
      if (matricula.estado !== 'ACTIVA')
        throw conflicto('TRANSICION_NO_PERMITIDA', `${matricula.estudiante} ya no está activo en este curso.`);
      await manager.query(
        `UPDATE servicios_educativos.inscripcion_curso SET estado = 'RETIRADA', fecha_baja = $2, motivo_baja = $3
          WHERE id_inscripcion = $1`,
        [id, await hoyDe(manager), motivo],
      );
      return { mensaje: `${matricula.estudiante} dejó el curso. Su cobro no cambió.`, numero: vivo?.numero ?? null };
    });
  }

  // ── Piezas ──────────────────────────────────────────────────────────────────────────────

  private async primerCobro(tarea: Tarea, cuerpo: Cuerpo, id: string): Promise<string | null> {
    const matricula = await tomarMatricula(tarea, id);
    if (matricula.precio === null) return this.cobroNuevo(tarea, cuerpo, matricula, undefined, PANTALLA_ANTERIOR);
    // Vuelve a entrar después de anularse: el acuerdo anterior ya no rige.
    await escribirAcuerdo(tarea.manager, id, SIN_ACUERDO);
    const nueva = { ...matricula, ...SIN_ACUERDO };
    return this.cobroNuevo(tarea, cuerpo, nueva, undefined, PANTALLA_ANTERIOR);
  }

  /** `desde`: el día en que entró, si no es ahora. */
  private async cobroNuevo(
    tarea: Tarea,
    cuerpo: Cuerpo,
    matricula: MatriculaFila,
    desde?: string,
    falta = 'Anota cómo paga.',
  ) {
    const precio = matricula.precio_del_curso;
    if (precio === null) {
      const mensaje = 'Este curso no tiene precio. Pónselo antes de matricular; si es gratuito, escribe 0.';
      throw cuerpo.error('id_curso_version', mensaje, 'CURSO_SIN_PRECIO', UNPROCESSABLE_ENTITY);
    }
    const parte = cuerpo.parte('cobro') ?? cuerpo.falta('cobro', falta);
    const base = await precioBase(tarea.manager, parte, precio, { id: matricula.id_curso_version, desde });
    const acordado = await acordar(this.registro, this.reglas, tarea, parte, matricula, base.precio, base.parte);
    if (acordado.precio === 0) return null;
    const caja = await cajaDeQuienCobra(tarea, parte);
    return this.cobros.cobrar(tarea.manager, String(tarea.actor), acordado, leerPago(parte), caja);
  }

  /** Quien decide sobre un cobro lo hace sobre el que está viendo. */
  private conVersion(cuerpo: Cuerpo, vivo: CobroVivo | undefined): CobroVivo {
    if (!vivo) throw conflicto('SIN_COBRO', 'Esta matrícula no tiene un cobro registrado.');
    const version = cuerpo.entero('version_fila', 1, 1_000_000_000);
    if (version === null) cuerpo.falta('version_fila', 'Vuelve a abrir la matrícula.');
    if (version !== vivo.version_fila) throw versionDeFila({ numero: vivo.numero, version_fila: vivo.version_fila });
    return vivo;
  }

  private enTurno<T>(
    nombre: string,
    datos: unknown,
    solicitud: SolicitudIdempotente,
    trabajo: (tarea: Tarea, cuerpo: Cuerpo) => Promise<T>,
  ): Promise<T> {
    return this.registro.ejecutar(nombre, datos, solicitud, async (tarea, cuerpo) => {
      await tarea.manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      return trabajo(tarea, cuerpo);
    });
  }

  private async sobre(
    accion: string,
    id: string,
    datos: unknown,
    solicitud: SolicitudIdempotente,
    trabajo: (
      tarea: Tarea,
      cuerpo: Cuerpo,
      matricula: MatriculaFila,
      vivo: CobroVivo | undefined,
    ) => Promise<{ mensaje: string; numero: string | null }>,
  ) {
    const { mensaje, numero } = await this.enTurno(
      `matricula.${accion}`,
      { ...(datos as Fila), id_inscripcion: id },
      solicitud,
      async (tarea, cuerpo) => {
        const matricula = await tomarMatricula(tarea, id);
        return trabajo(tarea, cuerpo, matricula, await this.cobros.vivo(tarea.manager, id));
      },
    );
    return { success: true, message: mensaje, data: { id_inscripcion: id, numero_declaracion: numero } };
  }
}
