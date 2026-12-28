import { Injectable } from '@nestjs/common';
import { describir, DIAS } from '../../registros/dominio/sesiones';
import type { EstadoCita } from '../dominio/tipos';
import { llaveDeSaldo, UnionCobro } from '../union-cobro';
import { noEncontrado } from '../agenda.errores';
import type { SerieFila } from './citas.repository';
import type { Db, SesionAgenda } from './sesion-agenda.service';

export interface Referencia {
  id: string;
  nombre: string;
}
export interface Fila {
  id_cita: string;
  version: number;
  estado: EstadoCita;
  id_tutor: string;
  fecha: string;
  hora_inicio: string;
  hora_fin: string;
  tutor: Referencia;
  aula: Referencia;
  /** `General` llega como nulo. */
  materia: Referencia & { tema: string | null; subtema: string | null };
  motivo: string;
  nota: string | null;
  alumnos: Array<
    Referencia & {
      precio: string;
      precio_si_falta: string;
      cargo: string | null;
      falta: boolean;
      total_acordado: string | null;
    }
  >;
  hora_inicio_real: string | null;
  hora_fin_real: string | null;
  numero_clase: string | null;
  observacion: string | null;
  fin_sin_confirmar: boolean;
  iniciada_sola: boolean;
  correccion_fin: object | null;
  pago_tutor_cargo: string | null;
  serie: (Omit<SerieFila, 'termina_tras'> & Record<string, unknown> & { tras: number | null }) | null;
  cancelacion: object | null;
  atraso: object | null;
  inicio_por: object | null;
  cierre_por: object | null;
  reapertura: object | null;
  reprogramacion: object | null;
  ya_termino: boolean;
  de_otro_dia: boolean;
  por_regularizar: boolean;
  /** Agendada, ya terminó y nadie la inició ni la canceló. */
  sin_registrar: boolean;
  fin_anotado: boolean;
}

const nombre = (alias: string) => `CONCAT_WS(' ', ${alias}.nombres, ${alias}.apellidos)`;
const hora = (sql: string) => `to_char(${sql}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
export const instante = (sql: string) => `to_char(${sql} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const enLugar = (persona: string, motivo: string) =>
  `CASE WHEN ${motivo} IS NOT NULL THEN json_build_object('nombre', ${nombre(persona)}, 'motivo', ${motivo}) END`;

/** El tutor de la clase abrió su cierre: estuvo ahí. El que abre coordinación, por mirar, no dice nada. */
export const CIERRE_DEL_TUTOR = (c: string) => `EXISTS (SELECT 1 FROM servicios_educativos.cita_cierre ce
  JOIN persona.persona_tutor tc ON tc.id_persona = ce.id_usuario WHERE ce.id_cita = ${c}.id_cita AND tc.id_tutor = ${c}.id_tutor)`;
export const AHORA = 'servicios_educativos.fn_agenda_ahora()';
export const AHORA_INSTANTE = instante(`(${AHORA} AT TIME ZONE 'America/La_Paz')`);

/** Lo máximo que pudo seguir en curso la clase real de la cita. */
const LIMITE = (cita: string) => `(SELECT servicios_educativos.fn_limite_de_la_clase(real.hora_llegada)
  FROM servicios_educativos.clase_por_hora real WHERE real.id_clase = ${cita}.id_clase)`;
/** Para una cita en curso: ese momento ya pasó y nadie la cerró. */
export const POR_REGULARIZAR = (cita: string) => `${AHORA} > ${LIMITE(cita)}`;

/** Se cerró antes de que existieran las declaraciones: falta que el tutor revise lo cobrado y lo reenvíe. */
export const SIN_DECLARAR = (cita: string) =>
  `EXISTS (SELECT 1 FROM contabilidad.v_clase_sin_declarar v WHERE v.id_cita = ${cita}.id_cita)`;

/**
 * La cita tal como sale de la API. `condicion` elige cuáles; `$1` son los valores.
 * Una sola consulta: 300 citas con sus alumnos y totales de serie.
 */
const consulta = (condicion: string, deLaSerie: string) => `
WITH ahora AS MATERIALIZED (SELECT ${AHORA} AS t),
elegidas AS MATERIALIZED (
  SELECT c.* FROM servicios_educativos.cita c WHERE c.estado_registro = 'Activo' AND ${condicion}),
en_serie AS (
  SELECT s.id_cita,
         COUNT(*) FILTER (WHERE s.pendiente) OVER (PARTITION BY s.id_serie) AS total,
         COUNT(*) FILTER (WHERE s.pendiente) OVER (PARTITION BY s.id_serie ORDER BY s.inicio DESC, s.id_cita DESC) AS desde_esta
    FROM (SELECT m.id_cita, m.id_serie, m.inicio, m.estado = 'PROGRAMADA' AND m.inicio > ahora.t AS pendiente
            FROM servicios_educativos.cita m, ahora
           WHERE m.id_serie IN (SELECT id_serie FROM elegidas WHERE id_serie IS NOT NULL)
             AND m.estado_registro = 'Activo'${deLaSerie}) s),
alumnos AS (
  SELECT e.id_cita, json_agg(json_build_object(
           'id', e.id_estudiante::text, 'nombre', ${nombre('p')},
           'precio', e.precio::text, 'precio_si_falta', e.precio_si_falta::text, 'cargo', e.cargo::text,
           'descuento', CASE WHEN e.descuento_monto IS NOT NULL THEN json_build_object(
             'monto', e.descuento_monto::text, 'motivo', e.descuento_motivo, 'motivo_rebaja', e.descuento_motivo_codigo,
             'por', ${nombre('a')}, 'en', ${instante('e.descuento_en')}, 'por_autorizar', e.descuento_por_autorizar::text,
             'rechazado', e.descuento_rechazado::text,
             'autorizado_por', CASE WHEN e.descuento_autorizado IS NOT NULL THEN ${nombre('ra')} END) END,
           'total_acordado', CASE WHEN e.estado <> 'FALTO' THEN (e.precio - COALESCE(e.descuento_monto, 0))::text END,
           'falta', e.estado = 'FALTO') ORDER BY e.id_cita_estudiante) AS lista
    FROM servicios_educativos.cita_estudiante e
    JOIN persona.persona p ON p.id_persona = e.id_estudiante
    LEFT JOIN persona.persona a ON a.id_persona = e.descuento_por
    LEFT JOIN persona.persona ra ON ra.id_persona = e.descuento_resuelto_por
   WHERE e.id_cita IN (SELECT id_cita FROM elegidas) AND e.estado <> 'RETIRADO'
   GROUP BY e.id_cita)
SELECT c.id_cita::text, c.version_registro AS version, c.estado, c.id_tutor::text,
       to_char(c.inicio, 'YYYY-MM-DD') AS fecha, to_char(c.inicio, 'HH24:MI') AS hora_inicio, to_char(c.fin, 'HH24:MI') AS hora_fin,
       json_build_object('id', c.id_tutor::text, 'nombre', ${nombre('pt')}) AS tutor,
       json_build_object('id', c.id_aula::text, 'nombre', aula.nombre) AS aula,
       json_build_object('id', c.id_materia_tree::text, 'nombre', m.nombre, 'tema', NULLIF(m.tema, 'General'),
         'subtema', NULLIF(m.subtema, 'General')) AS materia,
       c.motivo, c.nota,
       CASE WHEN es.total - (c.estado = 'PROGRAMADA' AND c.inicio > ahora.t)::int > 0 THEN json_build_object(
         'id_serie', s.id_serie::text, 'dias', s.dias, 'hasta', s.hasta, 'cada_semanas', s.cada_semanas, 'tras', s.termina_tras,
         'programadas_desde_esta', es.desde_esta + (c.estado = 'PROGRAMADA' AND c.inicio <= ahora.t)::int,
         'programadas_total', es.total + (c.estado = 'PROGRAMADA' AND c.inicio <= ahora.t)::int) END AS serie,
       COALESCE(alumnos.lista, '[]') AS alumnos,
       ${hora('cph.hora_llegada')} AS hora_inicio_real, ${hora('cph.hora_salida')} AS hora_fin_real,
       c.numero AS numero_clase,
       CASE WHEN c.cancelacion_motivo IS NOT NULL THEN json_build_object('motivo', c.cancelacion_motivo,
         'detalle', c.cancelacion_detalle, 'fuera_de_plazo', c.cancelacion_fuera_de_plazo) END AS cancelacion,
       CASE WHEN c.atraso_registrado IS NOT NULL THEN json_build_object('motivo', c.atraso_motivo,
         'por', ${nombre('pa')}, 'registrada', ${instante('c.atraso_registrado')}) END AS atraso,
       ${enLugar('pi', 'c.iniciada_motivo')} AS inicio_por, ${enLugar('pc', 'c.cerrada_motivo')} AS cierre_por,
       CASE WHEN c.reabierta_motivo IS NOT NULL THEN json_build_object('motivo', c.reabierta_motivo, 'por', ${nombre('pr')},
         'en', ${instante('c.reabierta_en')}) END AS reapertura,
       c.observacion, c.fin_sin_confirmar, c.iniciada_sola, c.pago_tutor_cargo::text,
       CASE WHEN c.fin_anotado IS NOT NULL THEN json_build_object(
         'hora_anotada', ${hora('c.fin_anotado')}, 'motivo', c.fin_correccion_motivo) END AS correccion_fin,
       CASE WHEN c.id_cita_anterior IS NOT NULL OR c.reprogramacion_motivo IS NOT NULL THEN json_build_object(
         'motivo', c.reprogramacion_motivo, 'id_cita_anterior', c.id_cita_anterior::text,
         'id_cita_nueva', (SELECT n.id_cita::text FROM servicios_educativos.cita n
                            WHERE n.id_cita_anterior = c.id_cita AND n.estado_registro = 'Activo' LIMIT 1)) END AS reprogramacion,
       c.fin <= ahora.t AS ya_termino, c.inicio::date < ahora.t::date AS de_otro_dia,
       CASE c.estado WHEN 'EN_CURSO' THEN ${POR_REGULARIZAR('c')} WHEN 'OBSERVADA' THEN ${SIN_DECLARAR('c')} ELSE false END AS por_regularizar,
       c.estado = 'PROGRAMADA' AND c.fin <= ahora.t AS sin_registrar,
       c.estado = 'EN_CURSO' AND EXISTS (SELECT 1 FROM servicios_educativos.cita_cierre ce
         WHERE ce.id_cita = c.id_cita AND ce.hora_fin <= ${LIMITE('c')}) AS fin_anotado
  FROM elegidas c CROSS JOIN ahora
  JOIN persona.persona_tutor t ON t.id_tutor = c.id_tutor
  JOIN persona.persona pt ON pt.id_persona = t.id_persona
  JOIN infraestructura.espacio aula ON aula.id_espacio = c.id_aula
  JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
  LEFT JOIN alumnos ON alumnos.id_cita = c.id_cita
  LEFT JOIN servicios_educativos.cita_serie s ON s.id_serie = c.id_serie
  LEFT JOIN en_serie es ON es.id_cita = c.id_cita
  LEFT JOIN servicios_educativos.clase_por_hora cph ON cph.id_clase = c.id_clase
  LEFT JOIN persona.persona pa ON pa.id_persona = c.atraso_por
  LEFT JOIN persona.persona pi ON pi.id_persona = c.iniciada_por
  LEFT JOIN persona.persona pc ON pc.id_persona = c.cerrada_por
  LEFT JOIN persona.persona pr ON pr.id_persona = c.reabierta_por
 ORDER BY c.inicio, c.fin, c.id_cita`;

const CITA = 'SERVICIOS_EDUCATIVOS.CITA';

/** Lo que esta sesión puede hacer con la cita. Los servicios lo vuelven a exigir. */
export function accionesDe(
  sesion: SesionAgenda,
  cita: Pick<
    Fila,
    'id_tutor' | 'estado' | 'iniciada_sola' | 'ya_termino' | 'de_otro_dia' | 'por_regularizar' | 'fin_anotado'
  > & { cargo_observado: boolean },
): string[] {
  const mia = cita.id_tutor === sesion.idTutor;
  const puede = (propio: string, amplio: string) => (mia && sesion.puede(propio)) || sesion.puede(amplio);
  const edita = puede('TUTORIA.CITAS.EDITAR', `${CITA}.UPDATE`);
  const cancela = puede('TUTORIA.CITAS.CANCELAR', `${CITA}.CANCEL`);
  const dicta = puede('TUTORIA.CITAS.DICTAR', `${CITA}.DICTAR_POR_TUTOR`);
  const registraPasada = sesion.puede(`${CITA}.REGISTRAR_PASADA`);
  const descuenta = sesion.puede('SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR');
  const { estado } = cita;
  // Lo que no se registró en su día lo resuelve coordinación.
  const deSuDia = !(sesion.soloLoMio && cita.de_otro_dia);
  const programada = estado === 'PROGRAMADA' && deSuDia;
  const empezoSola = estado === 'EN_CURSO' && cita.iniciada_sola && deSuDia;
  // Coordinación la cambia aunque haya empezado: el tutor se enferma a media clase o hay que cambiar de aula.
  // EDITAR sigue después de su fin, pero solo para pasarla a más tarde (`exigirPorDelante`).
  const cambiable = programada || (estado === 'EN_CURSO' && !sesion.soloLoMio);
  return (
    [
      ['EDITAR', cambiable && edita],
      ['REPROGRAMAR', cambiable && edita],
      ['CANCELAR', cambiable && cancela],
      ['INICIAR', programada && dicta && !cita.ya_termino],
      ['NADIE_VINO', (cambiable || empezoSola) && dicta],
      ['REGISTRAR', programada && registraPasada && cita.ya_termino],
      ['CERRAR', estado === 'EN_CURSO' && dicta && (!sesion.soloLoMio || !cita.por_regularizar || cita.fin_anotado)],
      ['CORREGIR', (estado === 'OBSERVADA' || (estado === 'CANCELADA' && cita.cargo_observado)) && dicta],
      [
        'VOLVER_A_PROGRAMADA',
        ['POR_CONFIRMAR', 'OBSERVADA', 'NO_ASISTIO'].includes(estado) && !sesion.soloLoMio && registraPasada,
      ],
      ['DESCONTAR', (programada || estado === 'EN_CURSO') && descuenta],
    ] as Array<[string, boolean]>
  )
    .filter(([, si]) => si)
    .map(([accion]) => accion);
}

/** La repetición como la dice un curso. `dias` y `hasta` siguen como antes. */
function serieVista({ serie, hora_inicio: desde, hora_fin: hasta }: Pick<Fila, 'serie' | 'hora_inicio' | 'hora_fin'>) {
  if (!serie) return null;
  const { tras, ...suya } = serie;
  const turnos = suya.dias.map((dia) => ({ dia: DIAS[dia - 1], desde, hasta }));
  return {
    ...suya,
    termina: tras ? { tras } : { fecha: suya.hasta },
    texto: describir({ turnos, cadaSemanas: suya.cada_semanas, fin: suya.hasta, tras }),
  };
}

@Injectable()
export class CitasLectura {
  constructor(private readonly union: UnionCobro) {}

  /** `condicion` usa `c` y parámetros desde `$1`. La propiedad se añade aquí, no en quien llama. */
  async leer(db: Db, sesion: SesionAgenda, condicion: string, valores: unknown[]) {
    const mia = (alias: string) => (sesion.soloLoMio ? ` AND ${alias}.id_tutor = $${valores.length + 1}` : '');
    const filas = (await db.query(
      consulta(`(${condicion})${mia('c')}`, mia('m')),
      sesion.soloLoMio ? [...valores, sesion.idTutor] : valores,
    )) as Fila[];
    const deCadaCita = filas.flatMap(({ id_cita, fecha, hora_inicio_real, alumnos }) =>
      alumnos.map(({ id }) => ({
        idCita: id_cita,
        idEstudiante: id,
        fecha: hora_inicio_real?.slice(0, 10) ?? fecha,
      })),
    );
    const [declaraciones, saldos, aFavor, anticipos] = await Promise.all([
      this.union.leer(
        db,
        filas.map(({ id_cita }) => id_cita),
      ),
      this.union.saldos(db, deCadaCita),
      this.union.saldosAFavor(db, deCadaCita),
      this.union.anticipos(db, deCadaCita),
    ]);
    const coordina = [`${CITA}.UPDATE`, `${CITA}.DICTAR_POR_TUTOR`].some((permiso) => sesion.puede(permiso));
    return filas.map(({ id_tutor, ya_termino, de_otro_dia, fin_anotado, ...cita }) => ({
      ...cita,
      nota: coordina || id_tutor === sesion.idTutor ? cita.nota : null,
      serie: serieVista(cita),
      acciones: accionesDe(sesion, {
        ...cita,
        ...{ id_tutor, ya_termino, de_otro_dia, fin_anotado },
        cargo_observado: declaraciones.get(cita.id_cita)?.observada ?? false,
      }),
      precio_alumno: cita.alumnos[0]?.precio ?? '0.00',
      alumnos: cita.alumnos.map((alumno) => ({
        ...alumno,
        saldo_paquete_minutos: saldos.get(llaveDeSaldo(cita.id_cita, alumno.id)) ?? 0,
        saldo_a_favor_disponible: aFavor.get(llaveDeSaldo(cita.id_cita, alumno.id)) ?? '0.00',
        anticipo: anticipos.get(llaveDeSaldo(cita.id_cita, alumno.id)) ?? '0.00',
      })),
      declaracion: declaraciones.get(cita.id_cita)?.declaracion ?? null,
      numero_asiento: declaraciones.get(cita.id_cita)?.numero_asiento ?? null,
    }));
  }

  async una(db: Db, sesion: SesionAgenda, id: string) {
    const [cita] = /^[1-9]\d{0,17}$/.test(id) ? await this.leer(db, sesion, 'c.id_cita = $1', [id]) : [];
    if (!cita) throw noEncontrado();
    return cita;
  }
}

export type CitaVista = Awaited<ReturnType<CitasLectura['una']>>;
