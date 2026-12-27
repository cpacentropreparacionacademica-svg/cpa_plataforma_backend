import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { textoBuscado } from '../../../common/repositories/busqueda-persona';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { MOTIVOS_CLASE } from '../../../common/utils/motivo-clase.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { etiquetaOpcion } from '../../catalogos/opciones-etiquetas';
import { MIS_ESTUDIANTES } from '../../tutoria/recursos-propios';
import { parametro } from '../agenda.errores';
import { diasEntre } from '../dominio/fechas';
import { llaveDeSaldo, UnionCobro } from '../union-cobro';
import { AHORA, AHORA_INSTANTE, CitasLectura, POR_REGULARIZAR, SIN_DECLARAR } from './citas.lectura';
import { ReglasService } from './reglas.service';
import type { SesionAgenda } from './sesion-agenda.service';

type Fila = Record<string, unknown>;
type Consulta = Record<string, unknown>;

const MAXIMO_DIAS = 62;
/** Con más cambios que estos cuesta menos volver a pedir la agenda. */
const MAXIMO_CAMBIOS = 500;
const ACTIVO = (alias: string) => `LOWER(COALESCE(${alias}.estado_registro, 'activo')) = 'activo'`;
const PERSONA = (alias: string) => `CONCAT_WS(' ', ${alias}.nombres, ${alias}.apellidos)`;
const HORA = (sql: string) => `to_char(${sql}, 'HH24:MI')`;
export const MINUTO = (sql: string) => `to_char(${sql}, 'YYYY-MM-DD"T"HH24:MI')`;

const CURSOR = `(SELECT GREATEST((SELECT MAX(cambio) FROM servicios_educativos.cita),
                                 (SELECT cambio FROM servicios_educativos.agenda_fondo)))::text`;

@Injectable()
export class AgendaConsultaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly citas: CitasLectura,
    private readonly reglas: ReglasService,
    private readonly union: UnionCobro,
  ) {}

  async configuracion(sesion: SesionAgenda) {
    const [tutores, aulas, materias, cancelacion, rebaja, [hoy]] = (await Promise.all([
      this.dataSource.query(
        `SELECT t.id_tutor::text AS id, ${PERSONA('p')} AS nombre, COALESCE(k.color, 0) AS color
           FROM persona.persona_tutor t JOIN persona.persona p USING (id_persona)
           LEFT JOIN servicios_educativos.agenda_calendario k USING (id_tutor)
          WHERE t.estado_registro IS NOT FALSE AND ($1::bigint IS NULL OR t.id_tutor = $1) ORDER BY 2, 1`,
        [sesion.soloLoMio ? sesion.idTutor : null],
      ),
      this.dataSource.query(
        `SELECT e.id_espacio::text AS id, e.nombre, COALESCE(k.color, 0) AS color
           FROM infraestructura.espacio e LEFT JOIN servicios_educativos.agenda_calendario k ON k.id_aula = e.id_espacio
          WHERE e.tipo = 'AULA' AND ${ACTIVO('e')} ORDER BY 2, 1`,
      ),
      // Una fila por materia: la general si existe, que es con la que se agenda.
      this.dataSource.query(
        `SELECT DISTINCT ON (nombre) id_tree::text AS id, nombre FROM servicios_educativos.materia_tree
          WHERE estado_registro IS NOT FALSE ORDER BY nombre, (tema = 'General' AND subtema = 'General') DESC, id_tree`,
      ),
      this.dataSource.query(
        `SELECT codigo AS valor, etiqueta, aplica_cargo FROM servicios_educativos.motivo_cancelacion m
          WHERE ${ACTIVO('m')} ORDER BY orden, codigo`,
      ),
      this.dataSource.query(
        `SELECT codigo AS valor, etiqueta, pide_detalle FROM servicios_educativos.motivo_rebaja m
          WHERE ${ACTIVO('m')} ORDER BY orden, codigo`,
      ),
      this.dataSource.query(
        `SELECT ${AHORA_INSTANTE} AS ahora, ${AHORA}::date::text AS fecha,
                (SELECT precio_hora::text FROM servicios_educativos.fn_tarifa_clase(NULL, NULL, NULL, ${AHORA}::date)) AS tarifa,
                (SELECT json_build_object('monto', pago_hora::text, 'origen', origen)
                   FROM servicios_educativos.fn_pago_hora_tutor($1, ${AHORA}::date)) AS pago`,
        [sesion.soloLoMio ? sesion.idTutor : null],
      ),
    ])) as [
      Fila[],
      Fila[],
      Fila[],
      Fila[],
      Fila[],
      Array<{ ahora: string; fecha: string; tarifa: string | null; pago: object | null }>,
    ];
    return {
      ahora: hoy.ahora,
      id_tutor_propio: sesion.idTutor,
      tutores,
      aulas,
      materias,
      motivos: MOTIVOS_CLASE.map((valor) => ({ valor, etiqueta: etiquetaOpcion(valor) })),
      motivos_cancelacion: cancelacion,
      motivos_rebaja: rebaja,
      tarifa_hora: hoy.tarifa,
      pago_hora: hoy.pago,
      reglas: await this.reglas.vigente(this.dataSource, hoy.fecha),
    };
  }

  async agenda(sesion: SesionAgenda, query: Consulta) {
    const rango = this.rango(query);
    // El cursor se lee antes: lo que cambie mientras tanto volverá a llegar, no se pierde.
    const { cursor, ahora } = await this.momento();
    const tutor = sesion.soloLoMio ? sesion.idTutor : null;
    const [citas, feriados, bloqueos, disponibilidad, cursos, ocupacion] = await Promise.all([
      this.citas.leer(this.dataSource, sesion, 'c.inicio >= $1::date AND c.inicio < $2::date + 1', rango),
      this.dataSource.query(
        `SELECT id_feriado::text AS id, fecha::text, nombre FROM servicios_educativos.feriado f
          WHERE ${ACTIVO('f')} AND fecha BETWEEN $1 AND $2 ORDER BY fecha`,
        rango,
      ),
      this.bloqueos(sesion, query),
      this.dataSource.query(
        `SELECT id_tutor::text, json_agg(json_build_object('dia', dia, 'hora_inicio', ${HORA('hora_inicio')},
                  'hora_fin', ${HORA('hora_fin')}) ORDER BY dia, hora_inicio) AS tramos
           FROM servicios_educativos.tutor_disponibilidad WHERE $1::bigint IS NULL OR id_tutor = $1
          GROUP BY id_tutor ORDER BY id_tutor`,
        [tutor],
      ),
      this.dataSource.query(
        `SELECT cc.id_clase_curso::text AS id, cv.nombre_version AS curso, cc.id_tutor::text, cc.id_aula::text,
                cc.fecha::text, ${HORA('cc.hora_inicio_real')} AS hora_inicio, ${HORA('cc.hora_fin_real')} AS hora_fin,
                cc.estado, cc.modalidad
           FROM servicios_educativos.clase_curso cc JOIN servicios_educativos.curso_version cv USING (id_curso_version)
          WHERE cc.fecha BETWEEN $1 AND $2 AND cc.estado_registro IS NOT FALSE AND ($3::bigint IS NULL OR cc.id_tutor = $3)
          ORDER BY cc.fecha, cc.hora_inicio_real, cc.id_clase_curso`,
        [...rango, tutor],
      ),
      tutor ? this.aulasDeOtros(tutor, rango) : [],
    ]);
    return { ahora, cursor, citas, feriados, bloqueos, disponibilidad, cursos, ocupacion_aulas: ocupacion };
  }

  /** En curso desde otro día sin que nadie las cerrara. No dependen del rango que se esté viendo. */
  porRegularizar(sesion: SesionAgenda) {
    const condicion = `(c.estado = 'EN_CURSO' AND ${POR_REGULARIZAR('c')}) OR (c.estado = 'OBSERVADA' AND ${SIN_DECLARAR('c')})
      OR (c.estado = 'PROGRAMADA' AND c.fin <= ${AHORA})`;
    return this.citas.leer(this.dataSource, sesion, condicion, []);
  }

  /** Clases de curso que ya pasaron sin asistencia: hasta tomarla no se sabe si se dictaron ni se pagan. */
  cursosSinAsistencia({ soloLoMio, idTutor }: SesionAgenda): Promise<Fila[]> {
    return this.dataSource.query(
      `SELECT s.id_clase_curso::text, cv.nombre_version AS curso, s.inicio::date::text AS fecha, ${HORA('s.inicio')} AS hora_inicio,
              ${HORA('s.fin')} AS hora_fin,
              CASE WHEN s.id_tutor IS NOT NULL THEN json_build_object('id', s.id_tutor::text, 'nombre', ${PERSONA('p')}) END AS tutor
         FROM servicios_educativos.v_sesion_curso s JOIN servicios_educativos.curso_version cv USING (id_curso_version)
         LEFT JOIN persona.persona_tutor t ON t.id_tutor = s.id_tutor LEFT JOIN persona.persona p ON p.id_persona = t.id_persona
        WHERE s.sin_asistencia AND ($1::bigint IS NULL OR s.id_tutor = $1) ORDER BY s.inicio, s.id_clase_curso LIMIT 200`,
      [soloLoMio ? idTutor : null],
    ) as Promise<Fila[]>;
  }

  async cambios(sesion: SesionAgenda, query: Consulta) {
    const rango = this.rango(query);
    const desdeCursor = String(query.cursor ?? '');
    if (!/^\d{1,18}$/.test(desdeCursor)) throw parametro('cursor', 'El cursor no es válido: vuelve a pedir la agenda.');
    const { cursor, ahora, fondo } = await this.momento();
    const tocadas = (await this.dataSource.query(
      `SELECT c.id_cita::text, c.id_serie::text FROM servicios_educativos.cita c
        WHERE c.cambio > $1 AND ($2::bigint IS NULL OR c.id_tutor = $2 OR EXISTS (
                SELECT 1 FROM servicios_educativos.cita_evento v WHERE v.id_cita = c.id_cita AND v.id_tutor_anterior = $2))
        LIMIT ${MAXIMO_CAMBIOS + 1}`,
      [desdeCursor, sesion.soloLoMio ? sesion.idTutor : null],
    )) as Array<{ id_cita: string; id_serie: string | null }>;
    const recargar =
      BigInt(fondo) > BigInt(desdeCursor) || BigInt(desdeCursor) > BigInt(cursor) || tocadas.length > MAXIMO_CAMBIOS;
    if (recargar) return { ahora, cursor, citas: [], retiradas: [], recargar };

    const ids = tocadas.map(({ id_cita }) => id_cita);
    const series = tocadas.flatMap(({ id_serie }) => id_serie ?? []);
    const citas = ids.length
      ? await this.citas.leer(
          this.dataSource,
          sesion,
          `c.inicio >= $1::date AND c.inicio < $2::date + 1 AND (c.id_cita = ANY ($3::bigint[]) OR ${HERMANAS('$4')})`,
          [...rango, ids, series],
        )
      : [];
    const visibles = new Set(citas.map(({ id_cita }) => id_cita));
    return { ahora, cursor, citas, retiradas: ids.filter((id) => !visibles.has(id)), recargar };
  }

  cita(sesion: SesionAgenda, id: string) {
    return this.citas.una(this.dataSource, sesion, id);
  }

  async historial(sesion: SesionAgenda, id: string) {
    await this.citas.una(this.dataSource, sesion, id);
    return this.dataSource.query(
      `SELECT v.id_evento::text AS id, to_char(v.fecha AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS fecha,
              v.tipo, v.estado_anterior, v.estado, v.version,
              CASE WHEN v.datos->>'iniciada_sola' = 'true' THEN 'Inicio automático' ELSE ${PERSONA('p')} END AS por, v.motivo, v.en_lugar_del_tutor, v.datos
         FROM servicios_educativos.cita_evento v LEFT JOIN persona.persona p ON p.id_persona = v.id_usuario
        WHERE v.id_cita = $1 AND ($2::text IS NULL OR v.datos->>'id_tutor' = $2) ORDER BY v.id_evento`,
      // Antes de pasar a este tutor la clase era de otro, con sus alumnos.
      [id, sesion.soloLoMio ? sesion.idTutor : null],
    ) as Promise<Fila[]>;
  }

  async estudiantes(sesion: SesionAgenda, query: Consulta) {
    const limite = Math.min(Math.max(Math.trunc(Number(query.limit)) || 20, 1), 100);
    const texto = textoBuscado(query.search);
    const filas = (await this.dataSource.query(
      `SELECT pe.id_persona::text AS id, ${PERSONA('alumno')} AS nombre FROM ${MIS_ESTUDIANTES.desde}
        WHERE ${sesion.soloLoMio ? MIS_ESTUDIANTES.pertenece : 'pe.estado_registro IS NOT FALSE AND $1::bigint IS NULL'}
          AND strpos(${sinTildes(PERSONA('alumno'))}, ${sinTildes('$2')}) > 0
        ORDER BY 2, 1 LIMIT ${limite}`,
      [sesion.soloLoMio ? sesion.idTutor : null, texto],
    )) as Array<{ id: string; nombre: string }>;
    // Todavía no hay cita: lo que podría usar hoy.
    const [{ fecha }] = (await this.dataSource.query(`SELECT ${AHORA}::date::text AS fecha`)) as Array<{
      fecha: string;
    }>;
    const saldos = await this.union.saldos(
      this.dataSource,
      filas.map(({ id }) => ({ idCita: '0', idEstudiante: id, fecha })),
    );
    return filas.map((fila) => ({ ...fila, saldo_paquete_minutos: saldos.get(llaveDeSaldo('0', fila.id)) ?? 0 }));
  }

  /** El tutor ve sus bloqueos y los de las aulas, que también le impiden agendar. */
  bloqueos(sesion: SesionAgenda, query: Consulta): Promise<Fila[]> {
    return this.dataSource.query(
      `SELECT b.id_bloqueo::text AS id, CASE WHEN b.id_tutor IS NULL THEN 'AULA' ELSE 'TUTOR' END AS tipo,
              COALESCE(b.id_tutor, b.id_aula)::text AS id_recurso, COALESCE(e.nombre, ${PERSONA('p')}) AS nombre,
              ${MINUTO('b.inicio')} AS desde, ${MINUTO('b.fin')} AS hasta,
              CASE WHEN $3::bigint IS NULL OR b.id_tutor = $3 THEN b.motivo ELSE 'Aula no disponible' END AS motivo
         FROM servicios_educativos.bloqueo_agenda b
         LEFT JOIN infraestructura.espacio e ON e.id_espacio = b.id_aula
         LEFT JOIN persona.persona_tutor t ON t.id_tutor = b.id_tutor
         LEFT JOIN persona.persona p ON p.id_persona = t.id_persona
        WHERE ${ACTIVO('b')} AND tsrange(b.inicio, b.fin) && tsrange($1::date, $2::date + 1)
          AND ($3::bigint IS NULL OR b.id_tutor = $3 OR b.id_aula IS NOT NULL)
        ORDER BY b.inicio, b.id_bloqueo`,
      [...this.rango(query), sesion.soloLoMio ? sesion.idTutor : null],
    ) as Promise<Fila[]>;
  }

  /** Los choques que ya existían al instalar la agenda, para que alguien los revise. */
  choquesPrevios(): Promise<Fila[]> {
    const uso = (lado: 'a' | 'b') => `json_build_object('origen', origen_${lado}, 'id', id_${lado}::text,
      'desde', ${MINUTO(`lower(periodo_${lado})`)}, 'hasta', ${MINUTO(`upper(periodo_${lado})`)}) AS ${lado}`;
    return this.dataSource.query(
      `SELECT id_choque_previo::text AS id, x.tipo, id_recurso::text, COALESCE(e.nombre, ${PERSONA('p')}) AS nombre,
              ${uso('a')}, ${uso('b')}
         FROM servicios_educativos.agenda_choque_previo x
         LEFT JOIN infraestructura.espacio e ON x.tipo = 'AULA' AND e.id_espacio = x.id_recurso
         LEFT JOIN persona.persona_tutor t ON x.tipo = 'TUTOR' AND t.id_tutor = x.id_recurso
         LEFT JOIN persona.persona p ON p.id_persona = CASE WHEN x.tipo = 'ALUMNO' THEN x.id_recurso ELSE t.id_persona END
        ORDER BY lower(periodo_a) DESC, id_choque_previo LIMIT 1000`,
    ) as Promise<Fila[]>;
  }

  private aulasDeOtros(idTutor: string, rango: [string, string]): Promise<Fila[]> {
    return this.dataSource.query(
      `SELECT o.id_recurso::text AS id_aula, to_char(lower(o.periodo), 'YYYY-MM-DD') AS fecha,
              ${HORA('lower(o.periodo)')} AS hora_inicio, ${HORA('upper(o.periodo)')} AS hora_fin
         FROM servicios_educativos.agenda_ocupacion o
        WHERE o.tipo = 'AULA' AND lower(o.periodo)::date BETWEEN $2 AND $3
          AND NOT EXISTS (SELECT 1 FROM servicios_educativos.agenda_ocupacion mia
                           WHERE mia.origen = o.origen AND mia.id_origen = o.id_origen AND mia.tipo = 'TUTOR' AND mia.id_recurso = $1)
        ORDER BY lower(o.periodo), 1`,
      [idTutor, ...rango],
    ) as Promise<Fila[]>;
  }

  private async momento() {
    const [fila] = (await this.dataSource.query(
      `SELECT ${AHORA_INSTANTE} AS ahora, ${CURSOR} AS cursor, (SELECT cambio FROM servicios_educativos.agenda_fondo)::text AS fondo`,
    )) as Array<{ ahora: string; cursor: string; fondo: string }>;
    return fila;
  }

  private rango(query: Consulta): [string, string] {
    const desde = exigirFecha(query.desde, 'desde');
    const hasta = exigirFecha(query.hasta, 'hasta');
    const dias = diasEntre(desde, hasta) + 1;
    if (dias < 1) throw parametro('hasta', 'La fecha final es anterior a la inicial.');
    if (dias > MAXIMO_DIAS) throw parametro('hasta', `Pide como máximo ${MAXIMO_DIAS} días.`);
    return [desde, hasta];
  }
}

/** Citas de esas series o de la serie de la que se separaron: sus totales también cambian. */
export const HERMANAS = (parametroSql: string) => `c.id_serie IN (
  SELECT s.id_serie FROM servicios_educativos.cita_serie s WHERE s.id_serie = ANY (${parametroSql}::bigint[])
  UNION SELECT s.id_serie_anterior FROM servicios_educativos.cita_serie s WHERE s.id_serie = ANY (${parametroSql}::bigint[]))`;
