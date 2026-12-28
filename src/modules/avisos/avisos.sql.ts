import { AHORA } from '../agenda/servicios/citas.lectura';

/** La hora de la agenda como instante: los avisos viven con el mismo reloj que las clases. */
export const INSTANTE = `(${AHORA} AT TIME ZONE 'America/La_Paz')`;

const ACTIVO = (alias: string) => `LOWER(COALESCE(${alias}.estado_registro, 'activo')) = 'activo'`;
/** Quien puede iniciar o cerrar en lugar del tutor es quien coordina. */
const COORDINA = 'SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR';

/** Si la cuenta `u` tiene ese permiso, igual que `leerCuentaDeAcceso`. */
export const TIENE = (permiso: string) => `(u.es_super_usuario OR EXISTS (
     SELECT 1 FROM seguridad.permiso p WHERE p.codigo = '${permiso}' AND ${ACTIVO('p')}
        AND NOT EXISTS (SELECT 1 FROM seguridad.usuario_permiso n
                         WHERE n.id_persona = u.id_persona AND n.id_permiso = p.id_permiso AND NOT n.permitido)
        AND (EXISTS (SELECT 1 FROM seguridad.usuario_permiso d
                      WHERE d.id_persona = u.id_persona AND d.id_permiso = p.id_permiso AND d.permitido)
          OR EXISTS (SELECT 1 FROM seguridad.usuario_rol ur JOIN seguridad.rol r USING (id_rol) JOIN seguridad.rol_permiso rp USING (id_rol)
                      WHERE ur.id_persona = u.id_persona AND rp.id_permiso = p.id_permiso AND ${ACTIVO('ur')} AND ${ACTIVO('r')}))))`;

/** Todas las cuentas a la vez, con lo que quiere recibir cada una. */
export const PERSONAS = `
  SELECT u.id_persona, t.id_tutor, c.coordina, COALESCE(f.clase_pronto, true) AS clase_pronto,
         COALESCE(f.minutos_antes, 15) AS minutos_antes, COALESCE(f.clase_empieza, true) AS clase_empieza,
         COALESCE(f.pendientes, true) AS pendientes, COALESCE(f.curso_termina, true) AS curso_termina
    FROM persona.persona_usuario u
    LEFT JOIN persona.persona_tutor t ON t.id_persona = u.id_persona AND t.estado_registro IS NOT FALSE
    LEFT JOIN servicios_educativos.aviso_preferencia f ON f.id_persona = u.id_persona
   CROSS JOIN LATERAL (SELECT ${TIENE(COORDINA)} AS coordina) c
   WHERE ${ACTIVO('u')} AND (c.coordina OR t.id_tutor IS NOT NULL)`;

const SIN_ASISTENCIA = (sesion: string) => `NOT EXISTS (SELECT 1 FROM servicios_educativos.asistencia_clase_curso s
  WHERE s.id_clase_curso = ${sesion}.id_clase_curso AND s.estado_registro IS NOT FALSE)`;

/** Las mismas comprobaciones que hace `iniciarSola`, para decir cuál la detuvo. */
const POR_QUE_NO_INICIO = `CASE
  WHEN contabilidad.fn_periodo_estado_en(c.inicio::date) IN ('CERRADO', 'EN_CIERRE') THEN 'MES_CERRADO'
  WHEN EXISTS (SELECT 1 FROM servicios_educativos.clase_por_hora o
                WHERE o.id_tutor = c.id_tutor AND o.estado_operativo = 'ABIERTA'
                  AND t <= servicios_educativos.fn_limite_de_la_clase(o.hora_llegada)) THEN 'OTRA_CLASE'
  WHEN t >= c.fin THEN 'TERMINO' END`;

/**
 * Lo que corresponde avisar ahora y todavía no se avisó, agrupado por persona, tipo y hora. Todo sale
 * de cómo están las clases en este momento, así que da igual cuánto estuvo apagado el servidor.
 *
 * Los pendientes se avisan hasta un día después: lo más viejo ya se ve en «por regularizar».
 * CURSO_TERMINA sale de la misma vista que «por terminar»: con grupo siguiente o descartado, no se avisa.
 */
export const POR_AVISAR = `
WITH ahora AS MATERIALIZED (SELECT ${AHORA} AS t),
clases AS MATERIALIZED (
  SELECT 'CITA' AS origen, c.id_cita AS id, c.id_tutor, c.inicio, c.fin, m.nombre, e.nombre AS aula,
         c.estado = 'PROGRAMADA' AS sin_iniciar, c.iniciada_por IS NOT NULL AS a_mano,
         c.estado = 'PROGRAMADA' AND c.atraso_registrado IS NULL AS no_inicio, c.estado = 'EN_CURSO' AS sin_cerrar,
         false AS sin_asistencia, servicios_educativos.fn_limite_de_la_clase(c.inicio) AS limite
    FROM servicios_educativos.cita c CROSS JOIN ahora
    JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
    JOIN infraestructura.espacio e ON e.id_espacio = c.id_aula
   WHERE c.inicio BETWEEN ahora.t - interval '2 days' AND ahora.t + interval '1 hour'
     AND c.estado_registro = 'Activo' AND c.estado NOT IN ('CANCELADA', 'REPROGRAMADA')
  UNION ALL
  SELECT 'SESION', k.id_clase_curso, k.id_tutor, k.fecha + k.hora_inicio_real, k.fecha + k.hora_fin_real, cv.nombre_version,
         CASE WHEN k.modalidad IS DISTINCT FROM 'Online' THEN e.nombre END, true, false, false, false,
         k.estado IN ('Programada', 'En curso') AND ${SIN_ASISTENCIA('k')} AND EXISTS (
           SELECT 1 FROM servicios_educativos.inscripcion_curso i
            WHERE i.id_curso_version = k.id_curso_version AND i.estado = 'ACTIVA' AND ${ACTIVO('i')}),
         k.fecha + time '23:59:59'
    FROM servicios_educativos.clase_curso k CROSS JOIN ahora
    JOIN servicios_educativos.curso_version cv USING (id_curso_version)
    LEFT JOIN infraestructura.espacio e ON e.id_espacio = k.id_aula
   WHERE k.fecha BETWEEN ahora.t::date - 2 AND ahora.t::date + 1 AND k.estado_registro IS NOT FALSE
     AND k.estado NOT IN ('Cancelada', 'Reprogramada')),
cursos AS (
  SELECT v.id_curso_version, cv.nombre_version, v.termina, u.ultima
    FROM servicios_educativos.v_curso_por_terminar v JOIN servicios_educativos.curso_version cv USING (id_curso_version) CROSS JOIN ahora
   CROSS JOIN LATERAL (
     SELECT MIN(k.fecha) AS primera, (array_agg(k.id_clase_curso ORDER BY k.fecha DESC, k.hora_inicio_real DESC))[1] AS ultima
       FROM servicios_educativos.clase_curso k
      WHERE k.id_curso_version = v.id_curso_version AND k.estado_registro IS NOT FALSE AND k.estado NOT IN ('Cancelada', 'Reprogramada')) u
   -- A una hora en que se pueda atender, no a medianoche. Uno que ni empezó no se anuncia.
   WHERE ahora.t::time BETWEEN '08:00' AND '20:00' AND u.primera <= ahora.t::date),
momentos AS (
  SELECT 'CLASE_PRONTO' AS tipo, c.inicio AS hora, c.inicio AS vence, NULL AS detalle, c.* FROM clases c, ahora WHERE c.sin_iniciar AND c.inicio > t
  UNION ALL
  SELECT 'CLASE_EMPIEZA', c.inicio, c.inicio + interval '15 minutes', NULL, c.* FROM clases c, ahora
   WHERE c.inicio <= t AND t < LEAST(c.fin, c.inicio + interval '15 minutes')
  UNION ALL
  -- Cinco minutos de margen: el tutor suele estar cerrando la clase anterior.
  SELECT 'CLASE_NO_INICIO', c.inicio, t + interval '2 hours', ${POR_QUE_NO_INICIO}, c.* FROM clases c, ahora
   WHERE c.no_inicio AND t >= c.inicio + interval '5 minutes' AND t < c.fin + interval '1 day'
  UNION ALL
  SELECT CASE c.origen WHEN 'CITA' THEN 'FALTA_CERRAR' ELSE 'FALTA_ASISTENCIA' END, c.fin, t + interval '2 hours', NULL, c.* FROM clases c, ahora
   WHERE (c.sin_cerrar OR c.sin_asistencia) AND t >= c.fin + interval '15 minutes' AND t < c.fin + interval '1 day'),
destinos AS (
  SELECT p.id_persona, m.tipo, m.hora, m.vence, m.detalle, m.origen, m.id, m.id AS id_enlace, m.nombre, m.aula, p.coordina,
         COALESCE(p.id_tutor = m.id_tutor, false) AS propia
    FROM momentos m CROSS JOIN ahora JOIN (${PERSONAS}) p ON p.coordina OR p.id_tutor = m.id_tutor
   WHERE CASE m.tipo
           WHEN 'CLASE_PRONTO' THEN p.clase_pronto AND m.inicio - p.minutos_antes * interval '1 minute' <= t
           -- Quien ya la inició sabe que empezó.
           WHEN 'CLASE_EMPIEZA' THEN p.clase_empieza AND NOT (m.a_mano AND COALESCE(p.id_tutor = m.id_tutor, false))
             -- A quien la recibió, o se la movieron, ya empezada se lo dijo ese aviso.
             AND NOT EXISTS (SELECT 1 FROM servicios_educativos.aviso g
                              WHERE g.id_persona = p.id_persona AND g.tipo IN ('CLASE_ASIGNADA', 'CLASE_MOVIDA')
                                AND g.creado >= m.hora AT TIME ZONE 'America/La_Paz'
                                AND g.enlace = CASE m.origen WHEN 'CITA' THEN '/calendario?cita=' ELSE '/tutor/cursos/' END || m.id)
           WHEN 'CLASE_NO_INICIO' THEN p.pendientes AND p.coordina
           -- Pasado el día, al tutor ya no le toca: lo resuelve coordinación.
           ELSE p.pendientes AND (p.coordina OR t <= m.limite) END
  UNION ALL
  SELECT p.id_persona, 'CURSO_TERMINA', c.termina::timestamp, t + interval '12 hours', NULL, 'CURSO', c.id_curso_version, c.ultima,
         c.nombre_version, NULL, true, false
    FROM cursos c CROSS JOIN ahora JOIN (${PERSONAS}) p ON p.coordina AND p.curso_termina)
SELECT d.id_persona::text, d.tipo, to_char(d.hora, 'YYYY-MM-DD"T"HH24:MI:SS') AS hora, to_char(ahora.t, 'YYYY-MM-DD') AS hoy,
       to_char(MAX(d.vence), 'YYYY-MM-DD"T"HH24:MI:SS') AS vence,
       json_agg(json_build_object('origen', d.origen, 'id', d.id::text, 'id_enlace', d.id_enlace::text, 'nombre', d.nombre,
         'aula', d.aula, 'detalle', d.detalle, 'propia', d.propia, 'como_tutor', d.propia AND NOT d.coordina) ORDER BY d.propia DESC, d.nombre, d.id) AS clases
  FROM destinos d CROSS JOIN ahora
 WHERE NOT EXISTS (SELECT 1 FROM servicios_educativos.aviso_clase x
                    WHERE x.id_persona = d.id_persona AND x.tipo = d.tipo AND x.origen = d.origen AND x.id_origen = d.id
                      -- Un curso que se corre unos días no se anuncia otra vez.
                      AND CASE d.tipo WHEN 'CURSO_TERMINA' THEN x.hora > d.hora - interval '14 days' ELSE x.hora = d.hora END)
 GROUP BY d.id_persona, d.tipo, d.hora, ahora.t
 ORDER BY d.hora, d.id_persona`;

/** ¿Sigue siendo cierto lo que dice el aviso? La clase está a esa hora y con ese tutor, y lo pendiente sigue pendiente. */
const EN_PIE = `
  CASE x.origen
    WHEN 'CITA' THEN EXISTS (
      SELECT 1 FROM servicios_educativos.cita c LEFT JOIN persona.persona_tutor t ON t.id_tutor = c.id_tutor
       WHERE c.id_cita = x.id_origen AND c.estado_registro = 'Activo' AND (NOT x.como_tutor OR t.id_persona = x.id_persona)
         AND CASE x.tipo WHEN 'FALTA_CERRAR' THEN c.fin = x.hora AND c.estado = 'EN_CURSO'
                         WHEN 'CLASE_NO_INICIO' THEN c.inicio = x.hora AND c.estado = 'PROGRAMADA'
                         ELSE c.inicio = x.hora AND c.estado NOT IN ('CANCELADA', 'REPROGRAMADA') END)
    WHEN 'SESION' THEN EXISTS (
      SELECT 1 FROM servicios_educativos.clase_curso k LEFT JOIN persona.persona_tutor t ON t.id_tutor = k.id_tutor
       WHERE k.id_clase_curso = x.id_origen AND k.estado_registro IS NOT FALSE AND k.estado NOT IN ('Cancelada', 'Reprogramada')
         AND (NOT x.como_tutor OR t.id_persona = x.id_persona)
         AND CASE x.tipo WHEN 'FALTA_ASISTENCIA' THEN k.fecha + k.hora_fin_real = x.hora AND k.estado <> 'Dictada' AND ${SIN_ASISTENCIA('k')}
                         ELSE k.fecha + k.hora_inicio_real = x.hora END)
    ELSE EXISTS (SELECT 1 FROM servicios_educativos.v_curso_por_terminar v WHERE v.id_curso_version = x.id_origen) END`;

/**
 * Suelta las clases de las que ya no es cierto lo avisado. El aviso que se queda sin ninguna se retira y
 * no se envía. Al borrar la clave, si vuelve a ser cierto —se deshizo la cancelación— se avisa otra vez.
 * `POR_AVISAR` nunca puede proponer algo que `EN_PIE` niegue: se avisaría en cada vuelta.
 */
export const RETIRAR = `
WITH caidas AS (
  DELETE FROM servicios_educativos.aviso_clase x USING servicios_educativos.aviso a
   WHERE a.id_aviso = x.id_aviso AND NOT (${EN_PIE})
     -- Un curso se anuncia hasta tres semanas antes de dejar de estar «por terminar».
     AND a.creado > ${INSTANTE} - CASE x.origen WHEN 'CURSO' THEN interval '30 days' ELSE interval '7 days' END
  RETURNING x.id_aviso),
retirados AS (
  UPDATE servicios_educativos.aviso a SET retirado = ${INSTANTE}
   WHERE a.id_aviso IN (SELECT id_aviso FROM caidas) AND a.retirado IS NULL
     AND NOT EXISTS (SELECT 1 FROM servicios_educativos.aviso_clase x WHERE x.id_aviso = a.id_aviso AND ${EN_PIE})
  RETURNING a.id_aviso)
UPDATE servicios_educativos.aviso_envio e SET estado = 'VENCIDO'
  FROM servicios_educativos.aviso a
 WHERE a.id_aviso = e.id_aviso AND e.estado = 'PENDIENTE'
   AND (a.vence <= ${INSTANTE} OR a.id_aviso IN (SELECT id_aviso FROM retirados))`;

/** Los avisos recientes con sus clases como están ahora, para volver a escribir lo que cambió. */
export const VIGENTES = `
SELECT a.id_aviso::text AS id, a.titulo, a.texto, a.enlace, a.id_persona::text, a.tipo,
       to_char(MIN(x.hora), 'YYYY-MM-DD"T"HH24:MI:SS') AS hora, to_char(a.creado AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD') AS hoy,
       json_agg(json_build_object('origen', x.origen, 'id', x.id_origen::text, 'id_enlace', x.id_origen::text, 'nombre', c.nombre,
         'aula', c.aula, 'detalle', x.detalle, 'propia', c.propia, 'como_tutor', x.como_tutor)
         ORDER BY c.propia DESC, c.nombre, x.id_origen) AS clases
  FROM servicios_educativos.aviso a JOIN servicios_educativos.aviso_clase x USING (id_aviso)
 CROSS JOIN LATERAL (
   SELECT m.nombre, e.nombre AS aula, COALESCE(t.id_persona = a.id_persona, false) AS propia
     FROM servicios_educativos.cita c
     JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
     JOIN infraestructura.espacio e ON e.id_espacio = c.id_aula
     LEFT JOIN persona.persona_tutor t ON t.id_tutor = c.id_tutor
    WHERE x.origen = 'CITA' AND c.id_cita = x.id_origen
   UNION ALL
   SELECT cv.nombre_version, CASE WHEN k.modalidad IS DISTINCT FROM 'Online' THEN e.nombre END, COALESCE(t.id_persona = a.id_persona, false)
     FROM servicios_educativos.clase_curso k
     JOIN servicios_educativos.curso_version cv USING (id_curso_version)
     LEFT JOIN infraestructura.espacio e ON e.id_espacio = k.id_aula
     LEFT JOIN persona.persona_tutor t ON t.id_tutor = k.id_tutor
    WHERE x.origen = 'SESION' AND k.id_clase_curso = x.id_origen) c
 WHERE a.creado > ${INSTANTE} - interval '1 day' AND a.retirado IS NULL AND x.origen <> 'CURSO'
 GROUP BY a.id_aviso`;

/** El aviso, de qué clases habla y un envío por dispositivo: o se guarda todo o nada. */
export const GUARDAR = `
WITH nuevo AS (
  INSERT INTO servicios_educativos.aviso (id_persona, tipo, titulo, texto, enlace, creado, vence)
  VALUES ($1, $2, $3, $4, $5, ${INSTANTE}, $6::timestamp AT TIME ZONE 'America/La_Paz') RETURNING id_aviso, id_persona, tipo),
de AS (
  INSERT INTO servicios_educativos.aviso_clase (id_persona, tipo, origen, id_origen, hora, id_aviso, como_tutor, detalle)
  SELECT n.id_persona, n.tipo, x.origen, x.id, $7::timestamp, n.id_aviso, x.como_tutor, x.detalle
    FROM nuevo n CROSS JOIN jsonb_to_recordset($8::jsonb) AS x(origen text, id bigint, como_tutor boolean, detalle text)),
envios AS (
  INSERT INTO servicios_educativos.aviso_envio (id_aviso, id_dispositivo, proximo)
  SELECT n.id_aviso, d.id_dispositivo, ${INSTANTE} FROM nuevo n JOIN servicios_educativos.aviso_dispositivo d USING (id_persona))
SELECT id_aviso::text FROM nuevo`;
