import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import {
  bloquearAlumnos,
  Db,
  exigirClave,
  exigirId,
  exigirNoSerAlumno,
  falta,
  fechaDeDocumento,
  Fila,
  hoyDe,
  noEncontrado,
  nombreDe,
  regla,
} from '../cobros.comun';
import { GestionDto } from './gestion.dto';
import { GESTION, PROMESA } from './gestiones.sql';

const QUE = 'No se encontró al alumno.';

/** El seguimiento de lo que debe un alumno. Solo se agrega: lo que se habló no se corrige. */
@Injectable()
export class GestionesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
  ) {}

  /** Lo último primero. */
  async listar(idEstudiante: string) {
    const alumno = await this.alumno(this.dataSource, idEstudiante);
    const [[seguimiento], gestiones] = (await Promise.all([
      this.dataSource.query(
        `SELECT ${PROMESA('v')} AS promesa FROM contabilidad.v_promesa_de_pago v WHERE v.id_estudiante = $1`,
        [idEstudiante],
      ),
      this.dataSource.query(
        `SELECT x.gestion FROM (SELECT g.id_gestion, json_build_object(${GESTION}) AS gestion FROM contabilidad.gestion_cobranza g
           JOIN persona.persona quien ON quien.id_persona = g.id_usuario_creador WHERE g.id_estudiante = $1) x ORDER BY x.id_gestion DESC LIMIT 200`,
        [idEstudiante],
      ),
    ])) as [Array<{ promesa: Fila }>, Array<{ gestion: Fila }>];
    return { alumno, promesa: seguimiento?.promesa ?? null, gestiones: gestiones.map(({ gestion }) => gestion) };
  }

  registrar(idPersona: string, idEstudiante: string, cuerpo: GestionDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const contenido = { id: idEstudiante, ...cuerpo };
    return this.idempotencia.ejecutar('cobranza.gestion', solicitud, contenido, async (manager) => {
      await this.alumno(manager, idEstudiante);
      exigirNoSerAlumno(idPersona, [idEstudiante]);
      // Con el alumno bloqueado: lo que debe no cambia mientras se anota lo que prometió.
      await bloquearAlumnos(manager, [idEstudiante]);
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
      const promesa = await this.promesa(manager, idEstudiante, cuerpo);
      const volver = await this.desdeHoy(manager, 'volver_el', cuerpo.volver_el);
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.gestion_cobranza (id_estudiante, fecha, medio, resultado, promesa_fecha, promesa_importe, volver_el, nota, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id_gestion::text AS id`,
        [
          ...[idEstudiante, fecha, cuerpo.medio, cuerpo.resultado, promesa.fecha, promesa.importe, volver],
          ...[cuerpo.nota || null, idPersona],
        ],
      )) as Array<{ id: string }>;
      const [{ gestion }] = (await manager.query(
        `SELECT json_build_object(${GESTION}) AS gestion FROM contabilidad.gestion_cobranza g
           JOIN persona.persona quien ON quien.id_persona = g.id_usuario_creador WHERE g.id_gestion = $1`,
        [id],
      )) as Array<{ gestion: Fila }>;
      return gestion;
    });
  }

  private async promesa(manager: EntityManager, idEstudiante: string, cuerpo: GestionDto) {
    const { resultado, promesa_importe } = cuerpo;
    if (resultado !== 'PROMETIO') {
      const campo = cuerpo.promesa_fecha ? 'promesa_fecha' : promesa_importe ? 'promesa_importe' : null;
      if (campo) throw regla('REGLA_NO_CUMPLIDA', campo, 'Eso va solo si prometió pagar.');
      return { fecha: null, importe: null };
    }
    const fecha = await this.desdeHoy(manager, 'promesa_fecha', cuerpo.promesa_fecha);
    if (!fecha) throw falta('promesa_fecha', 'Escribe qué día prometió pagar.');
    const [{ debe }] = (await manager.query(`SELECT contabilidad.fn_debe_alumno($1)::numeric(12,2)::text AS debe`, [
      idEstudiante,
    ])) as Array<{ debe: string }>;
    if (!aCentavos(debe)) throw regla('REGLA_NO_CUMPLIDA', 'resultado', 'Este alumno no debe nada.');
    if (promesa_importe && !aCentavos(promesa_importe))
      throw falta('promesa_importe', 'Escribe cuánto prometió pagar.');
    const importe = aCentavos(promesa_importe ?? debe);
    if (importe > aCentavos(debe)) {
      throw regla('REGLA_NO_CUMPLIDA', 'promesa_importe', `Debe Bs ${debe}: no puede prometer más que eso.`);
    }
    return { fecha, importe: aImporte(importe) };
  }

  private async desdeHoy(db: Db, campo: 'promesa_fecha' | 'volver_el', dia?: string | null): Promise<string | null> {
    if (!dia) return null;
    if (exigirFecha(dia, campo) >= (await hoyDe(db))) return dia;
    throw regla('FECHA_INVALIDA', campo, 'Ese día ya pasó.');
  }

  private async alumno(db: Db, id: string): Promise<{ id: string; nombre: string }> {
    const [alumno] = (await db.query(
      `SELECT e.id_persona::text AS id, ${nombreDe('p')} AS nombre FROM persona.persona_estudiante e JOIN persona.persona p USING (id_persona)
        WHERE e.id_persona = $1`,
      [exigirId(id, QUE)],
    )) as Array<{ id: string; nombre: string }>;
    if (!alumno) throw noEncontrado(QUE);
    return alumno;
  }
}
