import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { parametro } from '../../agenda/agenda.errores';
import { Fila, instante, nombreDe } from '../cobros.comun';

const FILTROS = ['desde', 'hasta', 'id_tutor', 'estado', 'page', 'limit', 'offset'];
const ESTADOS = ['DENTRO_DEL_LIMITE', 'POR_AUTORIZAR', 'AUTORIZADA', 'RECHAZADA'];

/** A quien faltó no se le rebaja, y una clase cancelada o movida no se cobra: no cuentan. */
const DE_CLASES = `
  SELECT 'CLASE' AS origen, c.id_cita, NULL::bigint AS id_inscripcion, c.version_registro, c.numero, COALESCE(k.hora_llegada, c.inicio) AS inicio, c.id_tutor, c.id_materia_tree, c.estado AS estado_cita,
         e.*, COALESCE(e.descuento_monto, 0) AS rebaja,
         CASE WHEN e.descuento_por_autorizar > 0 THEN 'POR_AUTORIZAR' WHEN e.descuento_rechazado IS NOT NULL THEN 'RECHAZADA'
              WHEN e.descuento_autorizado >= e.descuento_monto THEN 'AUTORIZADA' ELSE 'DENTRO_DEL_LIMITE' END AS estado_rebaja
    FROM servicios_educativos.cita c
    LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = c.id_clase
    JOIN LATERAL (SELECT x.id_estudiante, x.precio, x.descuento_monto, x.descuento_por_autorizar, x.descuento_rechazado,
                         x.descuento_autorizado, x.descuento_motivo, x.descuento_motivo_codigo, x.descuento_por, x.descuento_en,
                         x.descuento_resuelto_por, x.descuento_resuelto_en, x.descuento_resuelto_motivo
                    FROM servicios_educativos.cita_estudiante x
                   WHERE x.id_cita = c.id_cita AND x.estado NOT IN ('FALTO', 'RETIRADO')
                     AND (x.descuento_monto IS NOT NULL OR x.descuento_rechazado IS NOT NULL)) e ON true
   WHERE c.estado_registro = 'Activo' AND c.estado NOT IN ('CANCELADA', 'REPROGRAMADA')
     AND ($1::date IS NULL OR COALESCE(k.hora_llegada, c.inicio) >= $1) AND ($2::date IS NULL OR COALESCE(k.hora_llegada, c.inicio) < $2::date + 1)
     AND ($3::bigint IS NULL OR c.id_tutor = $3)`;

/** Una matrícula no tiene tutor: al filtrar por uno no aparece. */
const DE_MATRICULAS = `
  SELECT 'MATRICULA', NULL::bigint, i.id_inscripcion, d.version_registro, NULL::text, d.fecha::timestamp, NULL::bigint, NULL::bigint, NULL::text,
         i.id_estudiante, i.precio, i.descuento_monto, i.descuento_por_autorizar, i.descuento_rechazado, i.descuento_autorizado,
         i.descuento_motivo, i.descuento_motivo_codigo, i.descuento_por, i.descuento_en, i.descuento_resuelto_por,
         i.descuento_resuelto_en, i.descuento_resuelto_motivo, COALESCE(i.descuento_monto, 0),
         CASE WHEN i.descuento_por_autorizar > 0 THEN 'POR_AUTORIZAR' WHEN i.descuento_rechazado IS NOT NULL THEN 'RECHAZADA'
              WHEN i.descuento_autorizado >= i.descuento_monto THEN 'AUTORIZADA' ELSE 'DENTRO_DEL_LIMITE' END
    FROM servicios_educativos.inscripcion_curso i
    JOIN contabilidad.declaracion_cobro d ON d.id_inscripcion = i.id_inscripcion AND d.estado <> 'RETIRADA'
   WHERE (i.descuento_monto IS NOT NULL OR i.descuento_rechazado IS NOT NULL) AND $3::bigint IS NULL
     AND ($1::date IS NULL OR d.fecha >= $1) AND ($2::date IS NULL OR d.fecha <= $2)`;
const REBAJAS = `${DE_CLASES} UNION ALL ${DE_MATRICULAS}`;

/** Qué se rebajó, quién y por qué. Va aparte del dinero que faltó: una rebaja no es un faltante. */
@Injectable()
export class RebajasLectura {
  constructor(private readonly dataSource: DataSource) {}

  async listar(query: Record<string, unknown>) {
    const valores = this.filtros(query);
    const { limit, offset } = leerPaginacion(query);
    const elegidas = `WITH r AS (SELECT * FROM (${REBAJAS}) x WHERE $4::text IS NULL OR x.estado_rebaja = $4)`;
    const sumas = `COUNT(*)::int AS rebajas, COALESCE(SUM(r.precio), 0)::numeric(12,2)::text AS precio_de_lista,
      COALESCE(SUM(r.rebaja), 0)::numeric(12,2)::text AS rebajado,
      COALESCE(SUM(r.descuento_por_autorizar), 0)::numeric(12,2)::text AS por_autorizar,
      COALESCE(SUM(r.descuento_rechazado), 0)::numeric(12,2)::text AS rechazado`;
    const [[totales], por_tutor, rebajas] = (await Promise.all([
      this.dataSource.query(`${elegidas} SELECT ${sumas} FROM r`, valores),
      this.dataSource.query(
        `${elegidas} SELECT r.id_tutor::text AS id, ${nombreDe('p')} AS nombre, ${sumas}
           FROM r JOIN persona.persona_tutor t USING (id_tutor) JOIN persona.persona p USING (id_persona)
          GROUP BY r.id_tutor, p.id_persona ORDER BY SUM(r.rebaja) DESC, r.id_tutor`,
        valores,
      ),
      this.dataSource.query(
        `${elegidas} SELECT r.origen, r.id_cita::text, r.id_inscripcion::text, r.version_registro AS version, r.numero AS numero_clase, r.estado_cita,
                d.id_declaracion::text, d.numero AS numero_declaracion, r.inicio::date::text AS fecha,
                CASE WHEN r.id_tutor IS NOT NULL THEN json_build_object('id', r.id_tutor::text, 'nombre', ${nombreDe('pt')}) END AS tutor,
                json_build_object('id', r.id_estudiante::text, 'nombre', ${nombreDe('pe')}) AS alumno,
                COALESCE(m.nombre, cv.nombre_version) AS materia,
                r.precio::text, (r.precio - r.rebaja)::text AS total_acordado, r.rebaja::text,
                r.descuento_por_autorizar::text AS por_autorizar, r.descuento_rechazado::text AS rechazado, r.estado_rebaja AS estado,
                r.descuento_motivo AS motivo, r.descuento_motivo_codigo AS motivo_rebaja, ${nombreDe('pp')} AS por,
                ${instante('r.descuento_en')} AS en,
                CASE WHEN r.descuento_resuelto_por IS NOT NULL THEN json_build_object('por', ${nombreDe('pr')},
                  'en', ${instante('r.descuento_resuelto_en')}, 'motivo', r.descuento_resuelto_motivo) END AS resuelta
           FROM r LEFT JOIN persona.persona_tutor t USING (id_tutor) LEFT JOIN persona.persona pt ON pt.id_persona = t.id_persona
           JOIN persona.persona pe ON pe.id_persona = r.id_estudiante
           LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = r.id_materia_tree
           LEFT JOIN servicios_educativos.inscripcion_curso ic ON ic.id_inscripcion = r.id_inscripcion
           LEFT JOIN servicios_educativos.curso_version cv ON cv.id_curso_version = ic.id_curso_version
           LEFT JOIN persona.persona pp ON pp.id_persona = r.descuento_por
           LEFT JOIN persona.persona pr ON pr.id_persona = r.descuento_resuelto_por
           LEFT JOIN contabilidad.declaracion_cobro d ON (d.id_cita = r.id_cita OR d.id_inscripcion = r.id_inscripcion) AND d.estado <> 'RETIRADA'
          ORDER BY r.inicio DESC, r.id_cita DESC NULLS LAST, r.id_inscripcion DESC, r.id_estudiante LIMIT ${Math.min(limit, 200)} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Fila[], Fila[], Fila[]];
    return { totales, por_tutor, rebajas };
  }

  private filtros(query: Record<string, unknown>): unknown[] {
    const ajeno = Object.keys(query).find((nombre) => !FILTROS.includes(nombre));
    if (ajeno) throw parametro(ajeno.slice(0, 40), `El filtro ${ajeno.slice(0, 40)} no es válido aquí.`);
    const { estado, id_tutor } = query;
    if (estado && !ESTADOS.includes(String(estado))) throw parametro('estado', 'Ese estado no existe.');
    if (id_tutor && !/^[1-9]\d{0,17}$/.test(String(id_tutor))) throw parametro('id_tutor', 'Ese tutor no es válido.');
    return [
      query.desde ? exigirFecha(query.desde, 'desde') : null,
      query.hasta ? exigirFecha(query.hasta, 'hasta') : null,
      id_tutor || null,
      estado || null,
    ];
  }
}
