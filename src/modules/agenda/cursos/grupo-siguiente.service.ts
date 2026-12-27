import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { grupoDe } from '../../registros/dominio/grupo';
import { clasesDe } from '../../registros/dominio/sesiones';
import { noEncontrado } from '../agenda.errores';
import { diasEntre, sumarDias } from '../dominio/fechas';
import { AHORA } from '../servicios/citas.lectura';
import { MotorAgendaService } from '../servicios/motor-agenda.service';
import type { SesionAgenda } from '../servicios/sesion-agenda.service';
import { CursoRegla, leerCurso } from './curso-regla';

interface PorTerminar {
  id: string;
  termina: string;
  inscritos: number;
  hoy: string;
  id_producto_educativo: string;
  precio: string | null;
  id_tutor: string | null;
  id_aula: string | null;
  modalidad: string;
}

const ACTIVO = (alias: string) => `LOWER(COALESCE(${alias}.estado_registro::text, 'activo')) IN ('activo', 'true')`;

/** El grupo que sigue cuando un curso termina: se propone armado, y alguien lo confirma o lo descarta. */
@Injectable()
export class GrupoSiguienteService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
  ) {}

  async porTerminar() {
    const filas = (await this.dataSource.query(
      `SELECT v.id_curso_version::text AS id, v.termina::text, v.inscritos, (SELECT ${AHORA})::date::text AS hoy,
              cv.id_producto_educativo::text, cv.precio_version::text AS precio, t.id_tutor::text, e.id_espacio::text AS id_aula,
              COALESCE(u.modalidad, 'Presencial') AS modalidad
         FROM servicios_educativos.v_curso_por_terminar v JOIN servicios_educativos.curso_version cv USING (id_curso_version)
        CROSS JOIN LATERAL (SELECT cc.id_tutor, cc.id_aula, cc.modalidad FROM servicios_educativos.clase_curso cc
                             WHERE cc.id_curso_version = v.id_curso_version AND cc.estado_registro IS NOT FALSE
                               AND cc.estado NOT IN ('Cancelada', 'Reprogramada')
                             ORDER BY (cc.fecha_regla IS NULL) DESC, cc.fecha DESC, cc.id_clase_curso DESC LIMIT 1) u
         LEFT JOIN persona.persona_tutor t ON t.id_tutor = u.id_tutor AND ${ACTIVO('t')}
         LEFT JOIN infraestructura.espacio e ON e.id_espacio = u.id_aula AND ${ACTIVO('e')}
        ORDER BY v.termina, v.id_curso_version LIMIT 200`,
    )) as PorTerminar[];
    const cursos = await Promise.all(filas.map(({ id }) => leerCurso(this.dataSource, id)));
    return filas.flatMap((fila, i) => {
      const curso = cursos[i];
      const propuesta = curso && proponer(curso, fila);
      if (!propuesta) return [];
      return [
        {
          id_curso_version: curso.id,
          curso: curso.nombre,
          grupo: grupoDe(curso.nombre, curso.nombreVersion),
          ...{ termina: fila.termina, inscritos: fila.inscritos, propuesta },
        },
      ];
    });
  }

  noRepetir(sesion: SesionAgenda, id: string, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.no-repetir', solicitud, { id }, async ({ manager }) => {
      const curso = /^[1-9]\d{0,17}$/.test(id) ? await leerCurso(manager, id) : undefined;
      if (!curso?.activo) throw noEncontrado('Ese curso ya no está disponible.');
      await manager.query(
        `UPDATE servicios_educativos.curso_version SET no_repetir_en = now(), no_repetir_por = $2, id_usuario_modificacion = $2
          WHERE id_curso_version = $1 AND no_repetir_en IS NULL`,
        [curso.id, sesion.idPersona],
      );
      return { id_curso_version: curso.id };
    });
  }
}

/** Mismos días, horas, tutor, aula y precio; empieza en la primera clase que le tocaría al terminar, nunca antes de hoy. */
function proponer(curso: CursoRegla, fila: PorTerminar) {
  const { turnos, cadaSemanas, tras, base } = curso;
  const desde = sumarDias(fila.termina > fila.hoy ? fila.termina : fila.hoy, 1);
  const [primera] = clasesDe({ turnos, cadaSemanas, base, tras: 1, sin: [], fin: sumarDias(desde, 7 * 9) }, desde);
  if (!primera) return null;
  const dura = curso.inicio && curso.fin ? Math.max(diasEntre(curso.inicio, curso.fin), 0) : 0;
  return {
    id_producto_educativo: fila.id_producto_educativo,
    precio: fila.precio,
    id_tutor: fila.id_tutor,
    id_aula: fila.id_aula,
    modalidad: fila.modalidad,
    fecha_inicio: primera.fecha,
    horario: turnos,
    repeticion: { cada_semanas: cadaSemanas, termina: tras ? { tras } : { fecha: sumarDias(primera.fecha, dura) } },
    repite_a: curso.id,
  };
}
