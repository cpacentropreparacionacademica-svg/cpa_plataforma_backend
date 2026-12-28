import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { LADO } from '../agenda/cursos/sesiones.repository';
import { AvisosTutorService, type Lado } from '../agenda/servicios/avisos-tutor.service';
import { AHORA } from '../agenda/servicios/citas.lectura';
import { elegirGrupo, grupoDe, nombreCompleto } from './dominio/grupo';
import { Cuerpo } from './dominio/cuerpo';
import { avisosDeFeriados, columnas, exigirGrupoNuevo, exigirLibre } from './dominio/ocupacion';
import { guardarHorario, leerHorario, leerRepeticion, programar, reglaDe } from './dominio/repeticion';
import { comparable, Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;
const TIPOS = ['CURSO', 'TALLER'] as const;
const MODALIDADES = ['Presencial', 'Online', 'Híbrido'] as const;

/** Un curso con su horario y todas sus clases, y la matrícula de sus alumnos. */
@Injectable()
export class CursosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
    private readonly avisos: AvisosTutorService,
  ) {}

  /** Cursos en los que todavía se puede matricular, con su precio y sus lugares. */
  async abiertos() {
    const filas = (await this.dataSource.query(
      `SELECT cv.id_curso_version, pe.nombre AS curso, cv.nombre_version AS grupo, cv.fecha_inicio, cv.fecha_fin,
              COALESCE(cv.precio_version, pe.precio_base) AS precio, pe.lim_sup_estudiantes AS cupo,
              (SELECT count(*)::int FROM servicios_educativos.inscripcion_curso i
                WHERE i.id_curso_version = cv.id_curso_version AND i.estado = 'ACTIVA' AND LOWER(i.estado_registro) = 'activo') AS inscritos
         FROM servicios_educativos.curso_version cv JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
        WHERE COALESCE(cv.estado_registro, true) AND COALESCE(pe.estado_registro, true)
          AND (cv.fecha_fin IS NULL OR cv.fecha_fin >= $1)
        ORDER BY cv.fecha_inicio DESC NULLS LAST, pe.nombre, cv.id_curso_version LIMIT 500`,
      [hoyLaPaz()],
    )) as Fila[];
    const data = filas.map((fila) => ({ ...fila, grupo: grupoDe(String(fila.curso), String(fila.grupo)) }));
    return { success: true, message: 'Cursos abiertos.', data };
  }

  async registrar(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('curso', datos, solicitud, async (tarea, cuerpo) => {
      const turnos = leerHorario(cuerpo);
      const inicio = cuerpo.fechaDeDocumento('fecha_inicio') ?? cuerpo.falta('fecha_inicio', 'Elige cuándo empieza.');
      const repeticion = leerRepeticion(cuerpo) ?? {
        ...{ cadaSemanas: 1, tras: null, campoFin: 'fecha_fin' },
        fin: cuerpo.fecha('fecha_fin') ?? cuerpo.falta('fecha_fin', 'Elige cuándo termina.'),
      };
      const { cadaSemanas, tras } = repeticion;
      const regla = reglaDe(cuerpo, inicio, turnos, repeticion, [...new Set(cuerpo.fechas('sin_clases', 300))].sort());
      const sesiones = programar(cuerpo, regla, inicio, repeticion);
      const fin = repeticion.fin ?? sesiones[sesiones.length - 1].fecha;
      const precio = cuerpo.decimal('precio');
      const modalidad = cuerpo.opcion('modalidad', MODALIDADES) ?? 'Presencial';
      const [tutor, aula] = [cuerpo.id('id_tutor'), modalidad === 'Online' ? null : cuerpo.id('id_aula')];

      await this.registro.exigir(tarea, 'SERVICIOS_EDUCATIVOS.HORARIOS.CREATE', 'crear horarios');
      await this.registro.exigir(tarea, 'SERVICIOS_EDUCATIVOS.CLASE_CURSO.CREATE', 'programar clases de un curso');
      await this.registro.deAUno(tarea, 'programacion de cursos');
      await exigirLibre(tarea, cuerpo, sesiones, { tutor, aula });

      const producto = await this.producto(tarea, cuerpo, precio);
      const anterior = await this.anterior(tarea, cuerpo, producto.id);
      await exigirGrupoNuevo(tarea, cuerpo, { producto: producto.id, inicio, fin, turnos, tutor, cadaSemanas });
      const grupo = await elegirGrupo(tarea, cuerpo, producto, inicio);
      const horario = await guardarHorario(tarea.manager, tarea.actor ?? null, turnos, cadaSemanas);
      const [curso] = (await tarea.manager.query(
        `INSERT INTO servicios_educativos.curso_version
           (id_producto_educativo, nombre_version, fecha_inicio, fecha_fin, precio_version, id_horario, id_usuario,
            cada_semanas, termina_tras, sin_clases, repite_a, rige_desde)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date[], $11, $3) RETURNING id_curso_version`,
        [
          ...[producto.id, nombreCompleto(producto.nombre, grupo), inicio, fin, precio, horario, tarea.actor ?? null],
          ...[cadaSemanas, tras, regla.sin, anterior],
        ],
      )) as Fila[];
      const clases = (await tarea.manager.query(
        `INSERT INTO servicios_educativos.clase_curso
           (id_curso_version, id_aula, id_tutor, fecha, hora_inicio_real, hora_fin_real, modalidad, id_usuario)
         SELECT $1, $2, $3, s.fecha, s.desde, s.hasta, $4, $5
           FROM unnest($6::date[], $7::time[], $8::time[]) AS s(fecha, desde, hasta)
         RETURNING ${LADO}`,
        [curso.id_curso_version, aula, tutor, modalidad, tarea.actor ?? null, ...columnas(sesiones)],
      )) as Lado[];
      const [{ ahora }] = (await tarea.manager.query(
        `SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`,
      )) as Array<{ ahora: string }>;
      const quien = { manager: tarea.manager, ahora, sesion: { idPersona: tarea.actor ?? '0' } };
      await this.avisos.avisarNuevas(quien, 'SESION', clases);
      return {
        id_curso_version: String(curso.id_curso_version),
        curso: producto.nombre,
        grupo,
        clases: sesiones.length,
        primera: sesiones[0].fecha,
        ultima: sesiones[sesiones.length - 1].fecha,
        avisos: await avisosDeFeriados(tarea, sesiones),
      };
    });
    return { success: true, message: `${data.curso} quedó listo con ${data.clases} clases.`, data };
  }

  private async producto(tarea: Tarea, cuerpo: Cuerpo, precio: string | null): Promise<{ id: string; nombre: string }> {
    const elegido = cuerpo.id('id_producto_educativo');
    if (elegido) {
      const [fila] = (await tarea.manager.query(
        `SELECT nombre FROM servicios_educativos.producto_educativo WHERE id_producto_educativo = $1
            AND COALESCE(estado_registro, true) AND tipo_producto NOT IN ('CLASE_POR_HORA', 'PAQUETE_CLASES')`,
        [elegido],
      )) as Fila[];
      if (fila) return { id: elegido, nombre: String(fila.nombre) };
      throw cuerpo.error(
        'id_producto_educativo',
        'El curso elegido ya no está disponible.',
        'REFERENCIA_INEXISTENTE',
        UNPROCESSABLE_ENTITY,
      );
    }
    const nuevo = cuerpo.parte('curso') ?? cuerpo.falta('id_producto_educativo', 'Elige el curso o crea uno.');
    const nombre = nuevo.textoObligatorio('nombre', 150, 'Escribe el nombre del curso.');
    const tipo = nuevo.opcion('tipo_producto', TIPOS) ?? 'CURSO';
    const cupo = nuevo.entero('cupo', 1, 1000) ?? 30;
    await this.registro.exigir(tarea, 'SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO.CREATE', 'crear cursos nuevos');
    const [igual] = (await tarea.manager.query(
      `SELECT nombre FROM servicios_educativos.producto_educativo pe
        WHERE ${comparable('pe.nombre')} = ${comparable('$1::text')} AND COALESCE(estado_registro, true) LIMIT 1`,
      [nombre],
    )) as Fila[];
    if (igual)
      throw nuevo.error(
        'nombre',
        `Ya existe el curso ${igual.nombre}. Elígelo de la lista para abrir otro grupo.`,
        'YA_EXISTE',
        CONFLICT,
      );
    const [fila] = (await tarea.manager.query(
      `INSERT INTO servicios_educativos.producto_educativo (nombre, tipo_producto, precio_base, lim_sup_estudiantes, id_usuario)
       VALUES ($1, $2, $3, $4, $5) RETURNING id_producto_educativo`,
      [nombre, tipo, precio, cupo, tarea.actor ?? null],
    )) as Fila[];
    return { id: String(fila.id_producto_educativo), nombre };
  }

  /** El grupo que este continúa: existe, es del mismo curso y nadie abrió ya el siguiente. */
  private async anterior({ manager }: Tarea, cuerpo: Cuerpo, producto: string): Promise<string | null> {
    const id = cuerpo.id('repite_a');
    if (!id) return null;
    const [grupo] = (await manager.query(
      `SELECT cv.id_producto_educativo::text AS producto, (SELECT s.nombre_version FROM servicios_educativos.curso_version s
                WHERE s.repite_a = cv.id_curso_version AND s.estado_registro IS NOT FALSE) AS siguiente
         FROM servicios_educativos.curso_version cv WHERE cv.id_curso_version = $1 AND cv.estado_registro IS NOT FALSE`,
      [id],
    )) as Fila[];
    if (!grupo) {
      const mensaje = 'El grupo anterior ya no está disponible.';
      throw cuerpo.error('repite_a', mensaje, 'REFERENCIA_INEXISTENTE', UNPROCESSABLE_ENTITY);
    }
    if (grupo.producto !== producto) {
      const mensaje = 'El grupo siguiente es del mismo curso que el anterior.';
      throw cuerpo.error('repite_a', mensaje, 'REGLA_NO_CUMPLIDA', UNPROCESSABLE_ENTITY);
    }
    if (grupo.siguiente) {
      throw cuerpo.error('repite_a', `El grupo siguiente ya se abrió: ${grupo.siguiente}.`, 'YA_EXISTE', CONFLICT);
    }
    return id;
  }
}
