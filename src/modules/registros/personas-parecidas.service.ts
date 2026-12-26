import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PermissionService } from '../../common/services/permission.service';
import { PersonaVisibleService } from '../../common/services/persona-visible.service';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { Cuerpo } from './dominio/cuerpo';
import { activo, Fila, palabrasDe, RegistroService, Tarea } from './registro.service';

export interface Buscada {
  nombres: string;
  apellidos: string | null;
  telefono: string | null;
  fecha_nacimiento: string | null;
  email: string | null;
}

export interface Parecida {
  id_persona: string;
  nombre: string;
  telefono: string | null;
  fecha_nacimiento: string | null;
  coincide: string[];
  es: string[];
}

const NOMBRE = `CONCAT_WS(' ', p.nombres, p.apellidos)`;
const TELEFONO = (sql: string) => `right(regexp_replace(COALESCE(${sql}, ''), '\\D', '', 'g'), 8)`;
const MAXIMO = 6;

/** Cada ficha que dice qué es alguien en el centro, con el permiso que la abre. */
const FICHAS: Array<[es: string, permiso: string, existe: string]> = [
  ['estudiante', 'PERSONAS.PERSONA_ESTUDIANTE.READ', `persona.persona_estudiante`],
  ['responsable', 'PERSONAS.PERSONA_PADRE.READ', `persona.persona_padre`],
  ['tutor', 'PERSONAS.PERSONA_TUTOR.READ', `persona.persona_tutor`],
  ['personal', 'ADMINISTRACION.EMPLEADO.READ', `administracion.empleado`],
  ['acceso', 'PERSONAS.PERSONA_USUARIO.READ', `persona.persona_usuario`],
];

/** ¿Esta persona ya está registrada? Solo muestra a quien ya puede ver el que pregunta. */
@Injectable()
export class PersonasParecidasService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly permisos: PermissionService,
    private readonly personas: PersonaVisibleService,
    private readonly registro: RegistroService,
  ) {}

  async consultar(query: Fila, actor?: string) {
    const tarea = { manager: this.dataSource.manager, actor };
    const data = await this.buscar(tarea, leerPersona(Cuerpo.de(query), false));
    return { success: true, message: 'Personas parecidas.', data };
  }

  /**
   * Los datos de la persona de una tarea: la que ya existe (`id_persona`) o una nueva. Una nueva con el
   * nombre o el correo de otra se detiene hasta que quien registra confirme que es distinta.
   */
  async resolver(tarea: Tarea, cuerpo: Cuerpo): Promise<Fila> {
    const id = cuerpo.id('id_persona');
    if (id) return { id_persona: id };
    const nueva = leerPersona(cuerpo);
    // Un solo turno para toda persona nueva: «Ana Paz» y «Paz Ana», a la vez, también son la misma.
    await this.registro.deAUno(tarea, 'personas nuevas');
    if (cuerpo.si('es_otra_persona')) return { ...nueva };
    const [igual] = (await this.buscar(tarea, nueva)).filter(
      ({ coincide, fecha_nacimiento: fecha }) =>
        coincide.includes('correo') ||
        (coincide.includes('nombre') && !(fecha && nueva.fecha_nacimiento && fecha !== nueva.fecha_nacimiento)),
    );
    if (!igual) return { ...nueva };
    throw cuerpo.error(
      'nombres',
      `Ya está registrada una persona parecida: ${igual.nombre}. Elígela, o confirma que es otra.`,
      'PERSONA_PARECIDA',
      HttpStatus.CONFLICT,
    );
  }

  private async buscar({ manager, actor }: Tarea, buscada: Buscada): Promise<Parecida[]> {
    const nombre = [buscada.nombres, buscada.apellidos].filter(Boolean).join(' ');
    const filas = (await manager.query(
      `WITH b AS (
         SELECT ${palabrasDe('$1::text')} AS palabras,
                ${TELEFONO('$2::text')} AS telefono, LOWER(TRIM($3::text)) AS correo
       ), p AS (
         SELECT p.*, ${palabrasDe(NOMBRE)} AS palabras FROM persona.persona p WHERE ${activo('p')}
       ), c AS (
         SELECT p.*, p.palabras = b.palabras
                  OR (LEAST(cardinality(p.palabras), cardinality(b.palabras)) > 1
                      AND (p.palabras <@ b.palabras OR b.palabras <@ p.palabras)) AS por_nombre,
                length(b.telefono) >= 7 AND ${TELEFONO('p.telefono')} = b.telefono AS por_telefono,
                COALESCE(b.correo <> '' AND LOWER(TRIM(p.email)) = b.correo, false) AS por_correo
           FROM p CROSS JOIN b
       )
       SELECT id_persona, ${NOMBRE.replaceAll('p.', '')} AS nombre, telefono, fecha_nacimiento,
              por_nombre, por_telefono, por_correo
         FROM c WHERE por_nombre OR por_telefono OR por_correo
        ORDER BY por_correo DESC, por_nombre DESC, id_persona LIMIT 100`,
      [nombre, buscada.telefono, buscada.email],
    )) as Fila[];
    if (!filas.length) return [];
    const visibles = await this.personas.visibles(
      manager,
      filas.map(({ id_persona }) => id_persona),
      actor,
    );
    const suyas = filas.filter(({ id_persona }) => visibles.has(String(id_persona))).slice(0, MAXIMO);
    const es = await this.fichas(
      { manager, actor },
      suyas.map(({ id_persona }) => String(id_persona)),
    );
    return suyas.map((fila) => ({
      id_persona: String(fila.id_persona),
      nombre: String(fila.nombre),
      telefono: fila.telefono as string | null,
      fecha_nacimiento: fila.fecha_nacimiento as string | null,
      coincide: ['nombre', 'telefono', 'correo'].filter((dato) => fila[`por_${dato}`]),
      es: es.get(String(fila.id_persona)) ?? [],
    }));
  }

  private async fichas({ manager, actor }: Tarea, ids: string[]): Promise<Map<string, string[]>> {
    const porPersona = new Map<string, string[]>();
    for (const [es, permiso, tabla] of FICHAS) {
      if (!ids.length || (actor && !(await this.permisos.hasPermission(actor, permiso, manager)))) continue;
      const filas = (await manager.query(`SELECT id_persona FROM ${tabla} WHERE id_persona = ANY($1::bigint[])`, [
        ids,
      ])) as Fila[];
      for (const { id_persona } of filas) {
        porPersona.set(String(id_persona), [...(porPersona.get(String(id_persona)) ?? []), es]);
      }
    }
    return porPersona;
  }
}

export function leerPersona(cuerpo: Cuerpo, completa = true): Buscada {
  const nombres = cuerpo.texto('nombres', 100);
  if (completa && !nombres) cuerpo.falta('nombres', 'Escribe el nombre.');
  const email = cuerpo.texto('email', 200);
  if (completa && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw cuerpo.error('email', 'El correo no parece correcto. Revísalo.', 'DATO_INVALIDO', HttpStatus.BAD_REQUEST);
  }
  const fecha = completa ? cuerpo.fecha('fecha_nacimiento') : null;
  if (fecha && fecha > hoyLaPaz()) {
    throw cuerpo.error(
      'fecha_nacimiento',
      'Esa fecha todavía no llegó. Revisa el año.',
      'FECHA_INVALIDA',
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
  return {
    nombres: nombres ?? '',
    apellidos: cuerpo.texto('apellidos', 100),
    telefono: cuerpo.texto('telefono', 100),
    fecha_nacimiento: fecha,
    email,
  };
}
