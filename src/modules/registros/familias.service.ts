import { HttpStatus, Injectable } from '@nestjs/common';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { PersonaVisibleService } from '../../common/services/persona-visible.service';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { PersonasLifecycleService } from '../personas/personas-lifecycle.service';
import { Cuerpo } from './dominio/cuerpo';
import { PersonasParecidasService } from './personas-parecidas.service';
import { activo, comparable, Fila, RegistroService, Tarea } from './registro.service';

const NIVELES = ['PRIMARIA', 'SECUNDARIA'] as const;
const CURSOS = ['PRIMERO', 'SEGUNDO', 'TERCERO', 'CUARTO', 'QUINTO', 'SEXTO'] as const;
const TURNOS = ['MAÑANA', 'TARDE', 'NOCHE'] as const;
const CATEGORIAS = ['privada', 'convenio', 'fiscal'] as const;
const RESPONSABLES = 4;

export const nombreDe = (persona: Fila) => [persona.nombres, persona.apellidos].filter(Boolean).join(' ');

/** Un estudiante con su colegio y sus responsables: todo o nada. */
@Injectable()
export class FamiliasService {
  constructor(
    private readonly registro: RegistroService,
    private readonly parecidas: PersonasParecidasService,
    private readonly altas: PersonasLifecycleService,
    private readonly visibles: PersonaVisibleService,
  ) {}

  async registrarEstudiante(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('estudiante', datos, solicitud, async (tarea, cuerpo) => {
      const estudios = cuerpo.parte('estudiante') ?? cuerpo.falta('estudiante', 'Faltan los datos de estudio.');
      const responsables = cuerpo.lista('responsables', RESPONSABLES);
      const deEstudio = this.leerEstudios(estudios);
      const persona = await this.parecidas.resolver(tarea, cuerpo.parte('persona') ?? cuerpo);
      if (persona.id_persona) await this.exigirSinFicha(tarea, persona.id_persona);
      const unidad = await this.unidadEducativa(tarea, estudios);
      const alta = await this.altas.altaEstudiante(
        tarea.manager,
        { persona, estudiante: { ...deEstudio, id_unidad_educativa: unidad } },
        tarea.actor,
      );
      const idEstudiante = String(alta.persona.id_persona);
      const vinculados = await this.vincular(tarea, idEstudiante, responsables);
      return {
        id_persona: idEstudiante,
        nombre: nombreDe(alta.persona),
        codigo_estudiante: alta.estudiante.codigo_estudiante,
        responsables: vinculados.map(({ id_padre, id_persona, nombre }) => ({ id_padre, id_persona, nombre })),
        avisos: [...alta.warnings, ...vinculados.flatMap(({ aviso }) => aviso)],
      };
    });
    return { success: true, message: `${data.nombre} quedó registrado.`, data };
  }

  /** Sumar un responsable a alguien que ya es estudiante. */
  async agregarResponsables(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('responsable', datos, solicitud, async (tarea, cuerpo) => {
      const idEstudiante = cuerpo.idObligatorio('id_estudiante', 'Elige al estudiante.');
      const responsables = cuerpo.lista('responsables', RESPONSABLES);
      if (!responsables.length) cuerpo.falta('responsables', 'Agrega al menos un responsable.');
      const [estudiante] = (await tarea.manager.query(
        `SELECT p.nombres, p.apellidos FROM persona.persona_estudiante e JOIN persona.persona p USING (id_persona)
          WHERE e.id_persona = $1 AND ${activo('e')} FOR UPDATE OF e`,
        [idEstudiante],
      )) as Fila[];
      if (!estudiante) throw this.noExiste(cuerpo, 'id_estudiante', 'El estudiante elegido no existe o está inactivo.');
      const vinculados = await this.vincular(tarea, idEstudiante, responsables);
      return {
        id_persona: idEstudiante,
        nombre: nombreDe(estudiante),
        responsables: vinculados.map(({ id_padre, id_persona, nombre }) => ({ id_padre, id_persona, nombre })),
        avisos: vinculados.flatMap(({ aviso }) => aviso),
      };
    });
    return { success: true, message: 'Responsable agregado.', data };
  }

  private leerEstudios(cuerpo: Cuerpo): Fila {
    const tipo = cuerpo.opcionObligatoria(
      'tipo',
      ['COLEGIAL', 'UNIVERSITARIO'],
      'Elige si va al colegio o a la universidad.',
    );
    if (tipo === 'COLEGIAL') {
      return {
        tipo,
        nivel_actual: cuerpo.opcionObligatoria('nivel_actual', NIVELES, 'Elige el nivel.'),
        curso_actual: cuerpo.opcionObligatoria('curso_actual', CURSOS, 'Elige el curso.'),
        turno_actual: cuerpo.opcionObligatoria('turno_actual', TURNOS, 'Elige el turno.'),
      };
    }
    const esteAnio = Number(hoyLaPaz().slice(0, 4));
    return {
      tipo,
      carrera: cuerpo.textoObligatorio('carrera', 100, 'Escribe la carrera.'),
      anio_ingreso: cuerpo.entero('anio_ingreso', 1980, esteAnio + 1) ?? esteAnio,
    };
  }

  /** El colegio elegido, uno nuevo con su nombre, o ninguno. Uno nuevo con el mismo nombre es el mismo. */
  private async unidadEducativa(tarea: Tarea, estudios: Cuerpo): Promise<string | null> {
    const elegida = estudios.id('id_unidad_educativa');
    const nueva = estudios.parte('unidad_educativa');
    if (elegida || !nueva) return elegida;
    const nombre = nueva.textoObligatorio('nombre', 150, 'Escribe el nombre.');
    const categoria = nueva.opcionObligatoria('categoria', CATEGORIAS, 'Elige si es fiscal, de convenio o privada.');
    await this.registro.exigir(tarea, 'PERSONAS.UNIDAD_EDUCATIVA.CREATE', 'agregar un colegio o universidad');
    await this.registro.deAUno(tarea, `unidad ${nombre}`);
    const [igual] = (await tarea.manager.query(
      `SELECT id_unidad_educativa FROM persona.unidad_educativa u
        WHERE ${comparable('u.nombre')} = ${comparable('$1::text')} AND ${activo('u')} ORDER BY 1 LIMIT 1`,
      [nombre],
    )) as Fila[];
    if (igual) return String(igual.id_unidad_educativa);
    const [creada] = (await tarea.manager.query(
      `INSERT INTO persona.unidad_educativa (nombre, categoria, id_usuario) VALUES ($1, $2, $3)
       RETURNING id_unidad_educativa`,
      [nombre, categoria, tarea.actor ?? null],
    )) as Fila[];
    return String(creada.id_unidad_educativa);
  }

  private async vincular(tarea: Tarea, idEstudiante: string, responsables: Cuerpo[]) {
    const vinculados: Array<{ id_padre: string; id_persona: string; nombre: string; aviso: string[] }> = [];
    if (responsables.length) {
      await this.registro.exigir(tarea, 'PERSONAS.ESTUDIANTE_PADRE.CREATE', 'unir a un estudiante con su responsable');
    }
    for (const cuerpo of responsables) {
      const responsable = await this.responsable(tarea, cuerpo);
      if (responsable.id_persona === idEstudiante) {
        throw cuerpo.error(
          'id_persona',
          'El responsable no puede ser el mismo estudiante.',
          'REGLA_NO_CUMPLIDA',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      await tarea.manager.query(
        `INSERT INTO persona.estudiante_padre (id_padre, id_estudiante, id_usuario_creador) VALUES ($1, $2, $3)
         ON CONFLICT (id_padre, id_estudiante) DO UPDATE
           SET estado_registro = 'Activo', id_usuario_modificacion = EXCLUDED.id_usuario_creador`,
        [responsable.id_padre, idEstudiante, tarea.actor ?? null],
      );
      vinculados.push(responsable);
    }
    return vinculados;
  }

  /** La ficha de responsable de alguien ya registrado, o una nueva. */
  private async responsable(tarea: Tarea, cuerpo: Cuerpo) {
    const persona = await this.parecidas.resolver(tarea, cuerpo);
    if (persona.id_persona) {
      const conocida = await this.visibles.exigir(tarea.manager, String(persona.id_persona), tarea.actor);
      const [ficha] = (
        await tarea.manager.query(
          `UPDATE persona.persona_padre SET estado_registro = 'Activo' WHERE id_persona = $1 RETURNING id_padre`,
          [persona.id_persona],
        )
      )[0] as Fila[];
      if (ficha) {
        return {
          id_padre: String(ficha.id_padre),
          id_persona: String(persona.id_persona),
          nombre: nombreDe(conocida),
          aviso: [],
        };
      }
    } else if (String(persona.telefono ?? '').replace(/\D/g, '').length < 7) {
      cuerpo.falta('telefono', 'Escribe un teléfono para poder avisarle.');
    }
    await this.registro.exigir(tarea, 'PERSONAS.PERSONA_PADRE.CREATE', 'registrar a un responsable');
    const alta = await this.altas.altaPadre(tarea.manager, { persona, padre: {} }, tarea.actor);
    return {
      id_padre: String(alta.padre.id_padre),
      id_persona: String(alta.persona.id_persona),
      nombre: nombreDe(alta.persona),
      aviso: alta.warnings,
    };
  }

  private async exigirSinFicha({ manager }: Tarea, idPersona: unknown): Promise<void> {
    const filas = (await manager.query(`SELECT 1 FROM persona.persona_estudiante WHERE id_persona = $1`, [
      idPersona,
    ])) as unknown[];
    if (filas.length) throw yaEs('estudiante');
  }

  private noExiste(cuerpo: Cuerpo, campo: string, mensaje: string) {
    return cuerpo.error(campo, mensaje, 'REFERENCIA_INEXISTENTE', HttpStatus.UNPROCESSABLE_ENTITY);
  }
}

export const yaEs = (que: string) =>
  Cuerpo.de({}).error('id_persona', `Esta persona ya está registrada como ${que}.`, 'YA_EXISTE', HttpStatus.CONFLICT);
