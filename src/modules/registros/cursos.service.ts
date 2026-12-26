import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { Cuerpo } from './dominio/cuerpo';
import { Dia, DIAS, Sesion, sesionesDe, Turno } from './dominio/sesiones';
import { activo, comparable, Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;
const TIPOS = ['CURSO', 'TALLER'] as const;
const MODALIDADES = ['Presencial', 'Online', 'Híbrido'] as const;
const MAXIMO_SESIONES = 300;
const MESES = 'Enero Febrero Marzo Abril Mayo Junio Julio Agosto Septiembre Octubre Noviembre Diciembre'.split(' ');

/** Un curso con su horario y todas sus clases, y la matrícula de sus alumnos. */
@Injectable()
export class CursosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
  ) {}

  /** Cursos en los que todavía se puede matricular, con su precio y sus lugares. */
  async abiertos() {
    const data = (await this.dataSource.query(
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
    return { success: true, message: 'Cursos abiertos.', data };
  }

  async registrar(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('curso', datos, solicitud, async (tarea, cuerpo) => {
      const turnos = this.leerHorario(cuerpo);
      const inicio = cuerpo.fecha('fecha_inicio') ?? cuerpo.falta('fecha_inicio', 'Elige cuándo empieza.');
      const fin = cuerpo.fecha('fecha_fin') ?? cuerpo.falta('fecha_fin', 'Elige cuándo termina.');
      const sesiones = this.programar(cuerpo, turnos, inicio, fin);
      const precio = cuerpo.decimal('precio');
      const modalidad = cuerpo.opcion('modalidad', MODALIDADES) ?? 'Presencial';
      const [tutor, aula] = [cuerpo.id('id_tutor'), modalidad === 'Online' ? null : cuerpo.id('id_aula')];

      await this.registro.exigir(tarea, 'SERVICIOS_EDUCATIVOS.HORARIOS.CREATE', 'crear horarios');
      await this.registro.exigir(tarea, 'SERVICIOS_EDUCATIVOS.CLASE_CURSO.CREATE', 'programar clases de un curso');
      await this.registro.deAUno(tarea, 'programacion de cursos');
      await this.exigirLibre(tarea, cuerpo, sesiones, { tutor, aula });

      const producto = await this.producto(tarea, cuerpo, precio);
      const grupo = await this.nombreDeGrupo(tarea, cuerpo, producto.id, inicio);
      const horario = await this.guardarHorario(tarea, turnos);
      const [curso] = (await tarea.manager.query(
        `INSERT INTO servicios_educativos.curso_version
           (id_producto_educativo, nombre_version, fecha_inicio, fecha_fin, precio_version, id_horario, id_usuario)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id_curso_version`,
        [producto.id, grupo, inicio, fin, precio, horario, tarea.actor ?? null],
      )) as Fila[];
      await tarea.manager.query(
        `INSERT INTO servicios_educativos.clase_curso
           (id_curso_version, id_aula, id_tutor, fecha, hora_inicio_real, hora_fin_real, modalidad, id_usuario)
         SELECT $1, $2, $3, s.fecha, s.desde, s.hasta, $4, $5
           FROM unnest($6::date[], $7::time[], $8::time[]) AS s(fecha, desde, hasta)`,
        [curso.id_curso_version, aula, tutor, modalidad, tarea.actor ?? null, ...columnas(sesiones)],
      );
      return {
        id_curso_version: String(curso.id_curso_version),
        curso: producto.nombre,
        grupo,
        clases: sesiones.length,
        primera: sesiones[0].fecha,
        ultima: sesiones[sesiones.length - 1].fecha,
      };
    });
    return { success: true, message: `${data.curso} quedó listo con ${data.clases} clases.`, data };
  }

  async matricular(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('matricula', datos, solicitud, async ({ manager, actor }, cuerpo) => {
      const idCurso = cuerpo.idObligatorio('id_curso_version', 'Elige el curso.');
      const idEstudiante = cuerpo.idObligatorio('id_estudiante', 'Elige al estudiante.');
      const observaciones = cuerpo.texto('observaciones', 500);
      // El curso queda bloqueado: dos matrículas a la vez no pueden tomar el mismo último lugar.
      const [curso] = (await manager.query(
        `SELECT pe.nombre, cv.nombre_version, cv.fecha_fin, pe.lim_sup_estudiantes AS cupo,
                COALESCE(cv.precio_version, pe.precio_base) AS precio
           FROM servicios_educativos.curso_version cv JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
          WHERE cv.id_curso_version = $1 AND COALESCE(cv.estado_registro, true) FOR UPDATE OF cv`,
        [idCurso],
      )) as Fila[];
      if (!curso)
        throw cuerpo.error(
          'id_curso_version',
          'El curso elegido ya no está disponible.',
          'REFERENCIA_INEXISTENTE',
          UNPROCESSABLE_ENTITY,
        );
      if (curso.fecha_fin && String(curso.fecha_fin) < hoyLaPaz()) {
        throw cuerpo.error('id_curso_version', 'Este curso ya terminó.', 'CURSO_TERMINADO', UNPROCESSABLE_ENTITY);
      }
      const [alumno] = (await manager.query(
        `SELECT CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre FROM persona.persona_estudiante e JOIN persona.persona p USING (id_persona)
          WHERE e.id_persona = $1 AND ${activo('e')}`,
        [idEstudiante],
      )) as Fila[];
      if (!alumno)
        throw cuerpo.error(
          'id_estudiante',
          'El estudiante elegido no existe o está inactivo.',
          'REFERENCIA_INEXISTENTE',
          UNPROCESSABLE_ENTITY,
        );
      const [{ inscritos, ya }] = (await manager.query(
        `SELECT count(*)::int AS inscritos, COALESCE(bool_or(id_estudiante = $2), false) AS ya
           FROM servicios_educativos.inscripcion_curso
          WHERE id_curso_version = $1 AND estado = 'ACTIVA' AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo'`,
        [idCurso, idEstudiante],
      )) as Fila[];
      if (ya) throw cuerpo.error('id_estudiante', `${alumno.nombre} ya está en este curso.`, 'YA_EXISTE', CONFLICT);
      if (Number(inscritos) >= Number(curso.cupo)) {
        throw cuerpo.error(
          'id_curso_version',
          `El curso está lleno: sus ${curso.cupo} lugares están ocupados.`,
          'SIN_CUPO',
          CONFLICT,
        );
      }
      const [inscripcion] = (await manager.query(
        `INSERT INTO servicios_educativos.inscripcion_curso
           (id_curso_version, id_estudiante, fecha_inscripcion, observaciones, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id_curso_version, id_estudiante) DO UPDATE
           SET estado = 'ACTIVA', fecha_inscripcion = EXCLUDED.fecha_inscripcion, fecha_baja = NULL, motivo_baja = NULL,
               observaciones = COALESCE(EXCLUDED.observaciones, inscripcion_curso.observaciones), estado_registro = 'Activo'
         RETURNING id_inscripcion`,
        [idCurso, idEstudiante, hoyLaPaz(), observaciones, actor ?? null],
      )) as Fila[];
      return {
        id_inscripcion: String(inscripcion.id_inscripcion),
        estudiante: alumno.nombre,
        curso: curso.nombre,
        grupo: curso.nombre_version,
        precio: curso.precio,
        lugares_libres: Number(curso.cupo) - Number(inscritos) - 1,
      };
    });
    return { success: true, message: `${data.estudiante} quedó matriculado en ${data.curso}.`, data };
  }

  private leerHorario(cuerpo: Cuerpo): Turno[] {
    const turnos = cuerpo.lista('horario', DIAS.length).map((fila) => {
      const turno = {
        dia: fila.opcionObligatoria<Dia>('dia', DIAS, 'Elige el día.'),
        desde: fila.hora('desde'),
        hasta: fila.hora('hasta'),
      };
      if (turno.hasta <= turno.desde) {
        throw fila.error(
          'hasta',
          'La hora de salida debe ser después de la de entrada.',
          'REGLA_NO_CUMPLIDA',
          UNPROCESSABLE_ENTITY,
        );
      }
      return turno;
    });
    if (!turnos.length) cuerpo.falta('horario', 'Elige al menos un día de clase.');
    if (new Set(turnos.map(({ dia }) => dia)).size < turnos.length) {
      throw cuerpo.error('horario', 'Cada día va una sola vez.', 'REGLA_NO_CUMPLIDA', UNPROCESSABLE_ENTITY);
    }
    return turnos;
  }

  private programar(cuerpo: Cuerpo, turnos: Turno[], inicio: string, fin: string): Sesion[] {
    const regla = (campo: string, mensaje: string) =>
      cuerpo.error(campo, mensaje, 'REGLA_NO_CUMPLIDA', UNPROCESSABLE_ENTITY);
    if (fin < inicio) throw regla('fecha_fin', 'Debe terminar después de empezar.');
    if (Date.parse(fin) - Date.parse(inicio) > 366 * 86_400_000)
      throw regla('fecha_fin', 'Un curso dura como máximo un año.');
    const sesiones = sesionesDe(turnos, inicio, fin, cuerpo.fechas('sin_clases', 100));
    if (!sesiones.length) throw regla('horario', 'Entre esas fechas no cae ninguno de los días elegidos.');
    if (sesiones.length > MAXIMO_SESIONES)
      throw regla('fecha_fin', `Son más de ${MAXIMO_SESIONES} clases. Acorta las fechas.`);
    return sesiones;
  }

  /** El tutor y el aula no pueden tener otra clase de curso a la misma hora. */
  private async exigirLibre(
    { manager }: Tarea,
    cuerpo: Cuerpo,
    sesiones: Sesion[],
    usa: { tutor: string | null; aula: string | null },
  ) {
    const [choque] = (await manager.query(
      `SELECT to_char(s.fecha, 'DD/MM/YYYY') AS fecha, to_char(cc.hora_inicio_real, 'HH24:MI') AS hora, pe.nombre,
              cc.id_tutor = $4 AS del_tutor
         FROM unnest($1::date[], $2::time[], $3::time[]) AS s(fecha, desde, hasta)
         JOIN servicios_educativos.clase_curso cc ON cc.fecha = s.fecha AND cc.hora_inicio_real < s.hasta AND cc.hora_fin_real > s.desde
         JOIN servicios_educativos.curso_version cv USING (id_curso_version)
         JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
        WHERE COALESCE(cc.estado_registro, true) AND cc.estado NOT IN ('Cancelada', 'Reprogramada')
          AND (cc.id_tutor = $4 OR cc.id_aula = $5)
        ORDER BY s.fecha, s.desde LIMIT 1`,
      [...columnas(sesiones), usa.tutor, usa.aula],
    )) as Fila[];
    if (!choque) return;
    const quien = choque.del_tutor ? 'El tutor' : 'El aula';
    throw cuerpo.error(
      choque.del_tutor ? 'id_tutor' : 'id_aula',
      `${quien} ya tiene ${choque.nombre} el ${choque.fecha} a las ${choque.hora}. Elige otro horario u otra opción.`,
      'HORARIO_OCUPADO',
      CONFLICT,
    );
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

  /** «Marzo 2026», y «Marzo 2026 · grupo 2» si ese ya existe. */
  private async nombreDeGrupo({ manager }: Tarea, cuerpo: Cuerpo, idProducto: string, inicio: string): Promise<string> {
    const escrito = cuerpo.texto('grupo', 100);
    const filas = (await manager.query(
      `SELECT ${comparable('nombre_version')} AS nombre FROM servicios_educativos.curso_version
        WHERE id_producto_educativo = $1 AND COALESCE(estado_registro, true)`,
      [idProducto],
    )) as Fila[];
    const usados = new Set(filas.map(({ nombre }) => nombre));
    const [{ buscado }] = (await manager.query(`SELECT ${comparable('$1::text')} AS buscado`, [
      escrito ?? '',
    ])) as Fila[];
    if (escrito && usados.has(buscado)) {
      throw cuerpo.error('grupo', 'Este curso ya tiene un grupo con ese nombre. Ponle otro.', 'YA_EXISTE', CONFLICT);
    }
    if (escrito) return escrito;
    const base = `${MESES[Number(inicio.slice(5, 7)) - 1]} ${inicio.slice(0, 4)}`;
    let nombre = base;
    for (let n = 2; usados.has(nombre.toLowerCase()); n += 1) nombre = `${base} · grupo ${n}`;
    return nombre;
  }

  private async guardarHorario({ manager, actor }: Tarea, turnos: Turno[]): Promise<unknown> {
    // Los nombres de columna salen de DIAS, no de lo que llegó.
    const campos = turnos.flatMap(({ dia }) => [`hora_inicio_${dia}`, `hora_fin_${dia}`]);
    const valores = turnos.flatMap(({ desde, hasta }) => [desde, hasta]);
    const [fila] = (await manager.query(
      `INSERT INTO servicios_educativos.horarios (repeticion, id_usuario, ${campos.join(', ')})
       VALUES ('CADA SEMANA', $1, ${valores.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id_horario`,
      [actor ?? null, ...valores],
    )) as Fila[];
    return fila.id_horario;
  }
}

const columnas = (sesiones: Sesion[]) => [
  sesiones.map(({ fecha }) => fecha),
  sesiones.map(({ desde }) => desde),
  sesiones.map(({ hasta }) => hasta),
];
