import { HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import type { ResourceConfig } from '../../modules/resource-registry';
import { ErrorNegocio } from '../errors/error-negocio';
import { PermissionService } from './permission.service';

type Fila = Record<string, unknown>;
type Consultable = Pick<EntityManager, 'query'>;

/** Cada ficha que muestra a la persona, y el permiso que la abre. */
const FICHAS = [
  ['persona_estudiante', 'PERSONAS.PERSONA_ESTUDIANTE.READ'],
  ['persona_padre', 'PERSONAS.PERSONA_PADRE.READ'],
  ['persona_tutor', 'PERSONAS.PERSONA_TUTOR.READ'],
  ['persona_usuario', 'PERSONAS.PERSONA_USUARIO.READ'],
] as const;
const VER_PERSONAS = 'PERSONAS.PERSONA.READ';
/** Lo que se ve de una persona a través de cualquiera de sus fichas. */
const DE_LA_FICHA = 'id_persona, nombres, apellidos, telefono, fecha_nacimiento, email';

/**
 * A quién puede ver cada usuario. Ve a todas las personas, o a las que tienen una ficha que sus
 * permisos abren. Usar a una persona ya registrada en un alta exige verla de antes: la ficha
 * nueva la mostraría.
 */
@Injectable()
export class PersonaVisibleService {
  constructor(private readonly permissions: PermissionService) {}

  /** De `ids`, las personas que `actor` puede ver. Sin actor no hay sesiones que limitar. */
  async visibles(db: Consultable, ids: unknown[], actor?: string): Promise<Set<string>> {
    const todas = new Set(ids.map(String));
    if (!actor || !todas.size || (await this.veTodas(db, actor))) return todas;
    const fichas: string[] = [];
    for (const [tabla, permiso] of FICHAS) {
      if (await this.permissions.hasPermission(actor, permiso, db)) fichas.push(tabla);
    }
    if (!fichas.length) return new Set();
    const filas = (await db.query(
      fichas.map((tabla) => `SELECT id_persona FROM persona.${tabla} WHERE id_persona = ANY($1::bigint[])`).join(' UNION '),
      [[...todas]],
    )) as Fila[];
    return new Set(filas.map(({ id_persona }) => String(id_persona)));
  }

  /** Una persona ya registrada, bloqueada hasta que termine el alta, con lo que `actor` puede leer de ella. */
  async exigir(
    manager: EntityManager,
    id: number | string,
    actor?: string,
    { tambienInactiva = false } = {},
  ): Promise<Fila> {
    // La que no puede ver responde igual que la que no existe.
    const visible = (await this.visibles(manager, [id], actor)).has(String(id));
    const [persona] = visible
      ? ((await manager.query(
          `SELECT ${DE_LA_FICHA}, estado_registro FROM persona.persona WHERE id_persona = $1 FOR UPDATE`,
          [id],
        )) as Fila[])
      : [];
    const activa = String(persona?.estado_registro ?? 'activo').toLowerCase() === 'activo';
    if (persona && (activa || tambienInactiva)) {
      if (actor && !(await this.veTodas(manager, actor))) return persona;
      const [completa] = (await manager.query(`SELECT * FROM persona.persona WHERE id_persona = $1`, [id])) as Fila[];
      return completa;
    }
    throw new ErrorNegocio(
      HttpStatus.UNPROCESSABLE_ENTITY,
      persona
        ? 'La persona elegida está desactivada. Actívala antes de continuar.'
        : 'La persona elegida no existe o no está entre las que puedes ver. Vuelve a seleccionarla o pide a administración que la registre.',
      { code: 'REFERENCIA_INEXISTENTE', field: 'id_persona' },
    );
  }

  /** Lo que devuelve una edición: quien edita sin poder leer la ficha recibe solo lo que envió. */
  async recortarEdicion<T extends Fila>(
    db: Consultable,
    resource: ResourceConfig,
    ediciones: Array<{ fila: T; enviado: Fila }>,
    actor?: string,
  ): Promise<T[]> {
    const filas = ediciones.map(({ fila }) => fila);
    const muestraPersona = resource.personaJoin || resource.permissions?.read === VER_PERSONAS;
    if (!actor || !muestraPersona || (await this.permissions.hasPermission(actor, resource.permissions!.read!, db))) {
      return filas;
    }
    // El valor es el enviado, no el guardado: un campo que la edición ignora no debe mostrarse.
    return ediciones.map(({ fila, enviado }) => {
      const claves = resource.primaryKeys.map((clave) => [clave, fila[clave]]);
      const campos = Object.entries(enviado).filter(([campo]) => campo in fila && !resource.primaryKeys.includes(campo));
      return Object.fromEntries([...claves, ...campos]) as T;
    });
  }

  private veTodas(db: Consultable, actor: string): Promise<boolean> {
    return this.permissions.hasPermission(actor, VER_PERSONAS, db);
  }
}
