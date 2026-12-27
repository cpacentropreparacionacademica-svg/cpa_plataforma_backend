import type { RecursoPropio } from '../../common/propiedad/recurso-propio.service';
import { DIAS } from '../registros/dominio/sesiones';

const activo = (alias: string) => `LOWER(COALESCE(${alias}.estado_registro, 'activo')) = 'activo'`;
const nombreDe = (alias: string) => `CONCAT_WS(' ', ${alias}.nombres, ${alias}.apellidos)`;
const hora = (columna: string) => `to_char(${columna}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

/** Lo que se cobra por la clase: el parte, sin lo anulado, o lo acordado en el calendario. */
const precioDeLaClase = (alumno = '') => `COALESCE((
  SELECT SUM(v.monto_total) FROM contabilidad.venta_clase_registro v
   WHERE v.id_clase_por_hora = c.id_clase AND ${activo('v')}), (
  SELECT SUM(CASE WHEN ce.estado = 'FALTO' THEN COALESCE(ce.cargo, 0) ELSE ce.precio - COALESCE(ce.descuento_monto, 0) END)
    FROM servicios_educativos.cita ci JOIN servicios_educativos.cita_estudiante ce USING (id_cita)
   WHERE ci.id_clase = c.id_clase AND ce.estado <> 'RETIRADO' ${alumno}))`;
const PRECIO_DEL_ALUMNO = precioDeLaClase('AND ce.id_estudiante = pe.id_persona');

export const MIS_CLASES: RecursoPropio = {
  nombre: 'la clase',
  tabla: 'servicios_educativos.clase_por_hora',
  desde: `servicios_educativos.clase_por_hora c
    JOIN persona.persona alumno ON alumno.id_persona = c.id_estudiante
    JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
    LEFT JOIN infraestructura.espacio aula ON aula.id_espacio = c.id_aula`,
  llave: 'c.id_clase',
  pertenece: `c.id_tutor = $1 AND ${activo('c')}`,
  columnas: {
    id_clase: 'c.id_clase',
    id_estudiante: 'c.id_estudiante',
    estudiante: nombreDe('alumno'),
    materia: 'm.nombre',
    tema: 'm.tema',
    subtema: 'm.subtema',
    aula: 'aula.nombre',
    modalidad: 'c.modalidad',
    motivo: 'c.motivo',
    hora_llegada: hora('c.hora_llegada'),
    hora_salida: hora('c.hora_salida'),
    estado: 'c.estado_operativo',
    atrasada: 'c.atraso_registrado IS NOT NULL',
    precio: precioDeLaClase(),
  },
  filtros: {
    desde: { sql: 'c.hora_llegada >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'c.hora_llegada < $?::date + 1', tipo: 'fecha' },
    estado: { sql: 'c.estado_operativo = UPPER($?::text)', tipo: 'texto' },
    id_estudiante: { sql: 'c.id_estudiante = $?::bigint', tipo: 'entero' },
  },
  busqueda: `CONCAT_WS(' ', alumno.nombres, alumno.apellidos, m.nombre, m.tema)`,
  orden: 'c.hora_llegada DESC',
};

/** De la asistencia sale el pago: el tutor la toma ese día. Después la resuelve coordinación, como una clase. */
export const MOMENTO_ASISTENCIA = `CASE
  WHEN cc.fecha > servicios_educativos.fn_agenda_ahora()::date THEN 'FUTURA'
  WHEN servicios_educativos.fn_agenda_ahora()
       <= servicios_educativos.fn_limite_de_la_clase(cc.fecha + COALESCE(cc.hora_inicio_real, time '00:00')) THEN 'ABIERTA'
  ELSE 'PASADA' END`;

export const MIS_CLASES_CURSO: RecursoPropio = {
  nombre: 'la clase del curso',
  tabla: 'servicios_educativos.clase_curso',
  desde: `servicios_educativos.clase_curso cc
    JOIN servicios_educativos.curso_version cv ON cv.id_curso_version = cc.id_curso_version
    LEFT JOIN infraestructura.espacio aula ON aula.id_espacio = cc.id_aula`,
  llave: 'cc.id_clase_curso',
  pertenece: 'cc.id_tutor = $1 AND cc.estado_registro IS NOT FALSE',
  columnas: {
    id_clase_curso: 'cc.id_clase_curso',
    id_curso_version: 'cc.id_curso_version',
    curso: 'cv.nombre_version',
    aula: 'aula.nombre',
    fecha: 'cc.fecha::text',
    hora_inicio: 'cc.hora_inicio_real::text',
    hora_fin: 'cc.hora_fin_real::text',
    modalidad: 'cc.modalidad',
    estado: 'cc.estado',
    temas_revisados: 'cc.detalle_temas_revisados',
    momento_asistencia: MOMENTO_ASISTENCIA,
  },
  filtros: {
    desde: { sql: 'cc.fecha >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'cc.fecha <= $?::date', tipo: 'fecha' },
    estado: { sql: 'LOWER(cc.estado) = LOWER($?::text)', tipo: 'texto' },
    id_curso_version: { sql: 'cc.id_curso_version = $?::bigint', tipo: 'entero' },
  },
  busqueda: 'cv.nombre_version',
  orden: 'cc.fecha DESC, cc.hora_inicio_real DESC',
};

const DICTO_ESTE_CURSO = `EXISTS (
  SELECT 1 FROM servicios_educativos.clase_curso mia
   WHERE mia.id_curso_version = cv.id_curso_version AND mia.id_tutor = $1 AND mia.estado_registro IS NOT FALSE)`;

export const MIS_HORARIOS: RecursoPropio = {
  nombre: 'el curso',
  tabla: 'servicios_educativos.curso_version',
  desde: `servicios_educativos.curso_version cv
    LEFT JOIN servicios_educativos.horarios h ON h.id_horario = cv.id_horario AND h.estado_registro IS NOT FALSE`,
  llave: 'cv.id_curso_version',
  pertenece: `cv.estado_registro IS NOT FALSE AND ${DICTO_ESTE_CURSO}`,
  columnas: {
    id_curso_version: 'cv.id_curso_version',
    curso: 'cv.nombre_version',
    fecha_inicio: 'cv.fecha_inicio::text',
    fecha_fin: 'cv.fecha_fin::text',
    repeticion: 'h.repeticion',
    cada_semanas: 'cv.cada_semanas',
    dias: `(SELECT json_agg(json_build_object('dia', d.dia, 'desde', d.desde, 'hasta', d.hasta) ORDER BY d.orden)
      FROM (VALUES ${DIAS.map((dia, i) => `(${i}, '${dia}', h.hora_inicio_${dia}::text, h.hora_fin_${dia}::text)`).join(', ')})
        AS d(orden, dia, desde, hasta) WHERE d.desde IS NOT NULL)`,
  },
  filtros: {
    vigente_en: {
      sql: 'COALESCE(cv.fecha_inicio, $?::date) <= $?::date AND COALESCE(cv.fecha_fin, $?::date) >= $?::date',
      tipo: 'fecha',
    },
  },
  busqueda: 'cv.nombre_version',
  orden: 'cv.fecha_inicio DESC NULLS LAST',
};

/** Asignado por coordinación, con una clase o una cita conmigo, o inscrito en un curso que dicto. */
const ES_MI_ESTUDIANTE = `
  EXISTS (SELECT 1 FROM servicios_educativos.tutor_estudiante te
           WHERE te.id_estudiante = pe.id_persona AND te.id_tutor = $1 AND ${activo('te')}
             AND te.vigente_desde <= CURRENT_DATE AND (te.vigente_hasta IS NULL OR te.vigente_hasta > CURRENT_DATE))
  OR EXISTS (SELECT 1 FROM servicios_educativos.clase_por_hora c
              WHERE c.id_estudiante = pe.id_persona AND c.id_tutor = $1 AND c.estado_operativo <> 'ANULADA'
                AND ${activo('c')})
  OR EXISTS (SELECT 1 FROM servicios_educativos.inscripcion_curso i
               JOIN servicios_educativos.clase_curso cc ON cc.id_curso_version = i.id_curso_version
              WHERE i.id_estudiante = pe.id_persona AND i.estado <> 'RETIRADA' AND ${activo('i')}
                AND cc.id_tutor = $1 AND cc.estado_registro IS NOT FALSE)
  OR EXISTS (SELECT 1 FROM servicios_educativos.cita_estudiante ce JOIN servicios_educativos.cita ci USING (id_cita)
              WHERE ce.id_estudiante = pe.id_persona AND ce.estado <> 'RETIRADO' AND ci.id_tutor = $1
                AND ci.estado_registro = 'Activo' AND ci.estado NOT IN ('CANCELADA', 'REPROGRAMADA'))`;

/**
 * Del estudiante el tutor ve cuatro cosas: nombre, materias, precio de su clase y saldo de
 * paquete. Teléfono, correo, familia, colegio y deudas no están aquí a propósito.
 */
export const MIS_ESTUDIANTES: RecursoPropio = {
  nombre: 'el estudiante',
  tabla: 'persona.persona_estudiante',
  desde: `persona.persona_estudiante pe JOIN persona.persona alumno ON alumno.id_persona = pe.id_persona`,
  llave: 'pe.id_persona',
  pertenece: `pe.estado_registro IS NOT FALSE AND (${ES_MI_ESTUDIANTE})`,
  columnas: {
    id: 'pe.id_persona::text',
    id_estudiante: 'pe.id_persona',
    nombre: nombreDe('alumno'),
    saldo_paquete_minutos: `(SELECT COALESCE(SUM(q.minutos - q.reservados - q.usados - q.vencidos), 0)::int
      FROM contabilidad.paquete_alumno q WHERE q.id_estudiante = pe.id_persona AND q.estado IN ('VIGENTE', 'POR_CONFIRMAR')
       AND COALESCE(q.vence, 'infinity') >= servicios_educativos.fn_agenda_ahora()::date)`,
    materias: `ARRAY(SELECT DISTINCT m.nombre FROM servicios_educativos.clase_por_hora c
      JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
     WHERE c.id_estudiante = pe.id_persona AND c.id_tutor = $1 AND c.estado_operativo <> 'ANULADA' AND ${activo('c')}
     ORDER BY 1)`,
    precio_ultima_clase: `(SELECT ${PRECIO_DEL_ALUMNO} FROM servicios_educativos.clase_por_hora c
     WHERE c.id_estudiante = pe.id_persona AND c.id_tutor = $1 AND c.estado_operativo <> 'ANULADA' AND ${activo('c')}
       AND ${PRECIO_DEL_ALUMNO} IS NOT NULL
     ORDER BY c.hora_llegada DESC LIMIT 1)`,
    saldo_paquete: `GREATEST(COALESCE((SELECT SUM(vm.haber - vm.debe) FROM contabilidad.v_movimiento_contable vm
     WHERE vm.id_cuenta IN (SELECT ca.id_cuenta FROM contabilidad.cuenta_asignacion ca
                             WHERE ca.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO'
                               AND ca.id_persona_estudiante = pe.id_persona AND ${activo('ca')})), 0), 0)`,
  },
  filtros: {},
  busqueda: nombreDe('alumno'),
  orden: '3',
};

export const MIS_PAGOS: RecursoPropio = {
  nombre: 'el pago',
  tabla: 'contabilidad.pago_tutor',
  desde: 'contabilidad.pago_tutor pt',
  llave: 'pt.id_pago_tutor',
  // Un borrador todavía puede cambiar: se ve cuando contabilidad lo aprueba.
  pertenece: `pt.id_tutor = $1 AND pt.estado_pago <> 'BORRADOR' AND ${activo('pt')}`,
  columnas: {
    id_pago_tutor: 'pt.id_pago_tutor',
    numero: 'pt.numero',
    periodo_inicio: 'pt.periodo_inicio::date::text',
    periodo_fin: 'pt.periodo_fin::date::text',
    estado: 'pt.estado_pago',
    subtotal: 'pt.subtotal',
    ajustes: 'pt.ajustes',
    total: 'pt.total',
    motivo_ajuste: 'pt.motivo_ajuste',
    descuento_faltantes: 'pt.descuento_faltantes',
    a_entregar: 'pt.total - pt.descuento_faltantes',
    medio_pago: 'pt.medio_pago',
    fecha_pago: hora('pt.fecha_pago'),
  },
  filtros: {
    estado: { sql: 'pt.estado_pago = UPPER($?::text)', tipo: 'texto' },
    desde: { sql: 'COALESCE(pt.periodo_fin, pt.periodo_inicio) >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'pt.periodo_inicio < $?::date + 1', tipo: 'fecha' },
  },
  orden: 'pt.periodo_inicio DESC',
};
