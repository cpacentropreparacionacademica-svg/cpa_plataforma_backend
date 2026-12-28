import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PermissionService } from '../../../common/services/permission.service';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { sinTildes } from '../../../common/utils/sql.util';
import { ReglasService } from '../../agenda/servicios/reglas.service';
import { parametro } from '../../agenda/agenda.errores';
import { exigirId, hoyDe, noEncontrado, nombreDe } from '../../cobros/cobros.comun';
import { grupoDe } from '../dominio/grupo';
import { Fila } from '../registro.service';
import { avisosDeHorario } from './otras-clases';
import { proporcionalDe, proporcionalSiEntra } from './proporcional';
import { suGrupo } from './su-grupo';

const ESTADOS = [...['SIN_COBRO', 'POR_CONFIRMAR', 'OBSERVADA', 'CONFIRMADA', 'NO_CORRESPONDE', 'GRATUITA', 'ANULADA']];
const FILTROS = ['cobro', 'id_curso_version', 'buscar', 'rebaja', 'page', 'limit', 'offset'];

/** Anulada, su cobro se retiró: solo se muestra si se pide. */
const MATRICULAS = `
  SELECT i.id_inscripcion::text AS id, i.id_inscripcion AS orden, i.fecha_inscripcion::text AS fecha, i.estado, i.motivo_baja,
         i.id_curso_version, pe.nombre AS curso, cv.nombre_version AS grupo,
         json_build_object('id', i.id_estudiante::text, 'nombre', ${nombreDe('p')}) AS alumno,
         ${sinTildes(`${nombreDe('p')} || ' ' || cv.nombre_version`)} AS texto,
         COALESCE(cv.precio_version, pe.precio_base)::numeric(12,2)::text AS precio_del_curso, i.precio::text,
         (i.precio - COALESCE(i.descuento_monto, 0))::text AS total_acordado, i.descuento_monto::text AS rebaja,
         i.proporcional_clases, i.proporcional_de, i.descuento_motivo AS motivo_rebaja, ${nombreDe('pr')} AS rebajada_por, i.descuento_por::text AS id_rebajada_por,
         i.descuento_por_autorizar::text AS por_autorizar, i.descuento_rechazado::text AS rechazado, i.sin_cobro_motivo,
         i.id_usuario_creador::text AS id_matriculada_por,
         CASE WHEN LOWER(COALESCE(i.estado_registro, 'activo')) <> 'activo' THEN 'ANULADA' WHEN d.estado IS NOT NULL THEN d.estado
              WHEN i.sin_cobro_en IS NOT NULL THEN 'NO_CORRESPONDE' WHEN i.precio = 0 THEN 'GRATUITA' ELSE 'SIN_COBRO' END AS estado_cobro,
         CASE WHEN d.id_declaracion IS NOT NULL THEN json_build_object('id', d.id_declaracion::text, 'numero', d.numero, 'fecha', d.fecha::text,
           'version_fila', d.version_registro, 'observacion', d.observacion, 'efectivo', a.efectivo::text, 'qr', a.qr::text,
           'referencia_qr', a.referencia_qr, 'saldo_a_favor', a.saldo_a_favor::text, 'debe', a.debe::text,
           'queda_a_favor', a.queda_a_favor::text) END AS cobro,
         (SELECT json_build_object('importe', SUM(v.monto_total)::numeric(12,2)::text, 'fecha', MAX(t.fecha_transaccion)::text)
            FROM contabilidad.transaccion_detalle_venta v JOIN contabilidad.transaccion t USING (id_transaccion)
           WHERE d.id_declaracion IS NULL AND v.id_cliente = i.id_estudiante AND v.id_curso_version = i.id_curso_version
             AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = t.id_transaccion)
          HAVING COUNT(*) > 0) AS cobro_anterior,
         EXISTS (SELECT 1 FROM servicios_educativos.asistencia_clase_curso s JOIN servicios_educativos.clase_curso k USING (id_clase_curso)
                  WHERE ${suGrupo('k', 'i.id_curso_version', 'i.id_estudiante')} AND s.id_estudiante = i.id_estudiante AND COALESCE(s.estado_registro, true)
                    AND s.estado_asistencia IN ('Asistió', 'Tardanza', 'En línea')) AS asistio
    FROM servicios_educativos.inscripcion_curso i
    JOIN servicios_educativos.curso_version cv USING (id_curso_version)
    JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
    JOIN persona.persona p ON p.id_persona = i.id_estudiante
    LEFT JOIN persona.persona pr ON pr.id_persona = i.descuento_por
    LEFT JOIN contabilidad.declaracion_cobro d ON d.id_inscripcion = i.id_inscripcion AND d.estado <> 'RETIRADA'
    LEFT JOIN contabilidad.declaracion_alumno a ON a.id_declaracion = d.id_declaracion AND a.version = d.version`;

interface Quien {
  idPersona: string;
  matricula: boolean;
  autoriza: boolean;
  revierte: boolean;
}

/** Las matrículas con su cobro, y lo que cada quien puede hacer con ellas. */
@Injectable()
export class MatriculasLectura {
  constructor(
    private readonly dataSource: DataSource,
    private readonly permisos: PermissionService,
    private readonly reglas: ReglasService,
  ) {}

  async opciones(idPersona: string, idEstudiante: unknown, idCurso: unknown) {
    const db = this.dataSource;
    const [alumno, curso] = [idEstudiante, idCurso].map((id) =>
      /^[1-9]\d{0,17}$/.test(String(id ?? '')) ? String(id) : null,
    );
    const hoy = await hoyDe(db.manager);
    const { permisos } = await leerCuentaDeAcceso(db.manager, idPersona);
    const tieneCaja = permisos.has('CAJA.MI_CIERRE.CERRAR');
    const [motivos, tiendas, [{ saldo }], reglas, puedeRebajar] = await Promise.all([
      db.query(`SELECT codigo, etiqueta, pide_detalle FROM servicios_educativos.motivo_rebaja
                 WHERE LOWER(estado_registro) = 'activo' ORDER BY orden, etiqueta`),
      tieneCaja
        ? db.query(`SELECT id_tienda::text AS id, nombre FROM infraestructura.tienda
                     WHERE COALESCE(estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo') ORDER BY id_tienda`)
        : [],
      db.query(`SELECT COALESCE(contabilidad.fn_saldo_a_favor_sin($1::bigint, $2::date, NULL), 0)::text AS saldo`, [
        alumno,
        hoy,
      ]),
      this.reglas.vigente(db.manager, hoy),
      this.permisos.hasPermission(idPersona, 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR'),
    ]);
    const data = {
      ...{ motivos, tiene_caja: tieneCaja, tiendas, saldo_a_favor: saldo as string },
      // Si el curso ya empezó, cuánto le corresponde; y sus otras clases a esa hora.
      proporcional: curso && (await proporcionalSiEntra(db, curso)),
      avisos: curso && alumno ? await avisosDeHorario(db, curso, alumno) : [],
      ...{ rebaja_maxima_porcentaje: reglas.rebaja_maxima_porcentaje, puede_rebajar: puedeRebajar },
    };
    return { success: true, message: 'Cómo cobrar una matrícula.', data };
  }

  async listar(idPersona: string, query: Record<string, unknown>) {
    const ajeno = Object.keys(query).find((nombre) => !FILTROS.includes(nombre));
    if (ajeno) throw parametro(ajeno.slice(0, 40), `El filtro ${ajeno.slice(0, 40)} no es válido aquí.`);
    const { cobro, id_curso_version: curso, buscar, rebaja } = query;
    if (cobro && !ESTADOS.includes(String(cobro))) throw parametro('cobro', 'Ese estado de cobro no existe.');
    if (curso && !/^[1-9]\d{0,17}$/.test(String(curso))) throw parametro('id_curso_version', 'Ese curso no es válido.');
    if (rebaja && rebaja !== 'POR_AUTORIZAR') throw parametro('rebaja', 'Filtra por POR_AUTORIZAR.');
    const { limit, offset } = leerPaginacion(query);
    const valores = [curso || null, buscar ? String(buscar).slice(0, 80) : null, cobro || null, Boolean(rebaja)];
    const elegidas = `WITH m AS (SELECT * FROM (${MATRICULAS}) x
       WHERE ($1::bigint IS NULL OR id_curso_version = $1) AND ($2::text IS NULL OR strpos(texto, ${sinTildes('$2::text')}) > 0))`;
    const [filas, [resumen], quien] = await Promise.all([
      this.dataSource.query(
        `${elegidas} SELECT *, COUNT(*) OVER ()::int AS total FROM m
          WHERE CASE WHEN $3::text IS NULL THEN estado_cobro <> 'ANULADA' ELSE estado_cobro = $3 END
            AND (NOT $4::boolean OR (por_autorizar::numeric > 0 AND estado_cobro <> 'ANULADA'))
          ORDER BY fecha DESC, orden DESC LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ) as Promise<Fila[]>,
      this.dataSource.query(
        `${elegidas} SELECT ${ESTADOS.map((estado) => `COUNT(*) FILTER (WHERE estado_cobro = '${estado}')::int AS ${estado.toLowerCase()}`).join(', ')},
           COUNT(*) FILTER (WHERE por_autorizar::numeric > 0 AND estado_cobro <> 'ANULADA')::int AS rebajas_por_autorizar FROM m`,
        valores.slice(0, 2),
      ) as Promise<Fila[]>,
      this.quien(idPersona),
    ]);
    const data = filas.map((fila) => presentar(quien, fila));
    return { success: true, message: 'Matrículas.', data, resumen, total: Number(filas[0]?.total ?? 0) };
  }

  async una(idPersona: string, id: string) {
    const [fila] = (await this.dataSource.query(`SELECT * FROM (${MATRICULAS}) x WHERE orden = $1`, [
      exigirId(id, 'No se encontró la matrícula.'),
    ])) as Fila[];
    if (!fila) throw noEncontrado('No se encontró la matrícula.');
    const data = presentar(await this.quien(idPersona), fila);
    const { parte } = await proporcionalDe(this.dataSource, String(fila.id));
    return { success: true, message: 'Matrícula.', data: { ...data, proporcional: parte } };
  }

  private async quien(idPersona: string): Promise<Quien> {
    const [matricula, autoriza, revierte] = await Promise.all([
      this.permisos.hasPermission(idPersona, 'SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE'),
      this.permisos.hasPermission(idPersona, 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR'),
      this.permisos.hasPermission(idPersona, 'CONTABILIDAD.TRANSACCION.REVERT'),
    ]);
    return { idPersona, matricula, autoriza, revierte };
  }
}

/** Las acciones son una ayuda para la pantalla: cada una se vuelve a exigir al hacerla. */
function presentar({ idPersona, matricula, autoriza, revierte }: Quien, fila: Fila) {
  const { orden: _orden, texto: _texto, total: _total, id_rebajada_por, id_matriculada_por, ...resto } = fila;
  const { asistio, id_curso_version, ...datos } = resto;
  const cobro = String(fila.estado_cobro);
  const ajena = (fila.alumno as { id: string }).id !== idPersona;
  const abierta = cobro === 'POR_CONFIRMAR' || cobro === 'OBSERVADA';
  const acciones = (
    [
      ['COBRAR', matricula && (cobro === 'SIN_COBRO' || cobro === 'NO_CORRESPONDE')],
      ['NO_COBRAR', cobro === 'SIN_COBRO' && autoriza && ajena && id_matriculada_por !== idPersona],
      ['CORREGIR', matricula && cobro === 'OBSERVADA'],
      [
        'RESOLVER_REBAJA',
        abierta && Number(fila.por_autorizar) > 0 && autoriza && ajena && id_rebajada_por !== idPersona,
      ],
      [
        'ANULAR',
        matricula && cobro !== 'ANULADA' && !asistio && (cobro !== 'CONFIRMADA' || revierte) && (ajena || !fila.cobro),
      ],
      ['CAMBIAR_DE_GRUPO', matricula && cobro !== 'ANULADA' && fila.estado === 'ACTIVA'],
      ['DAR_DE_BAJA', matricula && cobro !== 'ANULADA' && fila.estado === 'ACTIVA'],
    ] as Array<[string, boolean]>
  )
    .filter(([, si]) => si)
    .map(([accion]) => accion);
  const grupo = grupoDe(String(fila.curso), String(fila.grupo));
  return { ...datos, id_curso_version: String(id_curso_version), grupo, asistio, acciones };
}
