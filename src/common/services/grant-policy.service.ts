import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { exigirPermisoDePago } from '../../modules/personas/pago-tutor';
import { ResourceConfig } from '../../modules/resource-registry';
import { cubre } from '../permisos/permisos.catalogo';
import { CuentaDeAcceso, leerCuentaDeAcceso } from '../permisos/permisos-efectivos';
import { NOMBRAMIENTOS } from '../permisos/solo-direccion';

type Values = Record<string, unknown>;
type Consultable = Pick<EntityManager, 'query'>;

interface Grant {
  roleIds?: unknown[];
  roleCodes?: string[];
  permissionIds?: unknown[];
}

/**
 * Nadie entrega más acceso del que tiene, ni toca la cuenta de quien tiene más.
 *
 * Tener permiso para administrar usuarios, roles o permisos dice QUÉ pantalla se puede
 * usar; esta regla limita HASTA DÓNDE:
 *   - la marca de superusuario y las cuentas que la tienen son solo de otro superusuario;
 *   - un rol o permiso solo lo asigna quien ya posee todo lo que concede (el permiso amplio
 *     cubre al que solo alcanza lo propio);
 *   - quitar acceso, desactivar o cambiar el correo de alguien exige tener al menos lo suyo;
 *   - única excepción: los `NOMBRAMIENTOS`, y solo para poner o quitar ese rol a otra persona.
 *
 * Dentro de una transacción se pasa su `manager` como `db`: pedir otra conexión con una ya
 * tomada agota el grupo y detiene toda la API.
 */
@Injectable()
export class GrantPolicyService {
  constructor(private readonly dataSource: DataSource) {}

  /** Alta de usuario con marca de superusuario o con roles iniciales. */
  async assertCanCreateUser(
    actorId: string | undefined,
    superUser: unknown,
    roleCodes: string[],
    db: Consultable = this.dataSource,
  ): Promise<void> {
    if (!actorId) return;
    const actor = await leerCuentaDeAcceso(db, actorId);
    if (actor.superUsuario) return;
    if (!isExplicitlyFalse(superUser)) this.denySuperUser();
    const propios = roleCodes.filter((codigo) => !puedeNombrar(actor, codigo));
    if (propios.length) await this.assertOwnsAll(actor, { roleCodes: propios }, db);
  }

  /** Dejar a otra persona con `roleCodes`. Lo que ya tenía y conserva no se está otorgando. */
  async assertCanSetRoles(
    actorId: string | undefined,
    targetId: string,
    roleCodes: string[],
    db: Consultable = this.dataSource,
  ): Promise<void> {
    if (!actorId) return;
    const actor = await leerCuentaDeAcceso(db, actorId);
    if (actor.superUsuario) return;
    await this.assertCoversAccount(await this.conNombramientos(actor, db), targetId, db);
    const { roles } = await leerCuentaDeAcceso(db, targetId);
    const nuevos = roleCodes.filter((codigo) => !roles.has(codigo) && !puedeNombrar(actor, codigo));
    if (nuevos.length) await this.assertOwnsAll(actor, { roleCodes: nuevos }, db);
  }

  /** Desactivar, renombrar, dar clave temporal o quitar roles a otra persona. */
  async assertCanManageAccount(
    actorId: string | undefined,
    targetId: unknown,
    db: Consultable = this.dataSource,
  ): Promise<void> {
    if (!actorId || String(targetId) === actorId) return;
    const actor = await leerCuentaDeAcceso(db, actorId);
    if (!actor.superUsuario) await this.assertCoversAccount(actor, targetId, db);
  }

  /** Alta, edición, lote o importación por el CRUD genérico. */
  async assertCanWrite(
    actorId: string | undefined,
    resource: ResourceConfig,
    payload: Values,
    ids: Values,
  ): Promise<void> {
    const table = `${resource.schema}.${resource.tableName}`;
    if (!actorId || !GOVERNED_TABLES.has(table)) return;
    const actor = await this.account(actorId);
    if (actor.superUsuario) return;
    const field = (name: string): unknown => assertPlainIdentifier(ids[name] ?? payload[name]);

    switch (table) {
      case 'persona.persona_usuario':
        if (!isExplicitlyFalse(payload.es_super_usuario)) this.denySuperUser();
        if (String(field('id_persona')) !== actorId) await this.assertCoversAccount(actor, field('id_persona'));
        return this.assertPersonChange(actor, actorId, field('id_persona'), payload, true);
      case 'seguridad.usuario_rol':
        return this.assertRoleAssignment(actor, actorId, field('id_rol'), field('id_persona'), payload);
      case 'seguridad.rol':
        // Editar un rol incluye reactivarlo; crearlo vacío no concede nada.
        return ids.id_rol === undefined ? undefined : this.assertOwnsAll(actor, { roleIds: [field('id_rol')] });
      case 'seguridad.rol_permiso':
        return this.assertOwnsAll(actor, { permissionIds: [field('id_permiso')] });
      case 'seguridad.usuario_permiso':
        await this.assertOwnsAll(actor, { permissionIds: [field('id_permiso')] });
        return this.assertTarget(
          actor,
          actorId,
          field('id_persona'),
          payload.permitido === undefined || isExplicitlyTrue(payload.permitido),
        );
      case 'seguridad.permiso':
        // El catálogo sale del código: aquí solo se corrige una descripción.
        field('id_permiso');
        throw new ForbiddenException('Solo un superusuario puede modificar el catálogo de permisos.');
      case 'persona.persona_tutor':
        await exigirPermisoDePago(this.dataSource, actor.permisos, field('id_tutor'), payload);
        return this.assertPersonChange(actor, actorId, await this.personOf(resource, field), payload, true);
      case 'persona.persona':
        return this.assertPersonChange(actor, actorId, field('id_persona'), payload, false);
      default:
        return this.assertPersonChange(actor, actorId, await this.personOf(resource, field), payload, true);
    }
  }

  private account(idPersona: unknown): Promise<CuentaDeAcceso> {
    return leerCuentaDeAcceso(this.dataSource, idPersona);
  }

  private async assertRoleAssignment(
    actor: CuentaDeAcceso,
    actorId: string,
    roleId: unknown,
    targetId: unknown,
    payload: Values,
  ): Promise<void> {
    const adds = isActive(payload.estado_registro);
    const [role] = isIdentifier(roleId)
      ? ((await this.dataSource.query(`SELECT codigo::text FROM seguridad.rol WHERE id_rol = $1`, [
          String(roleId).trim(),
        ])) as Array<{ codigo: string }>)
      : [];
    if (role && isIdentifier(targetId) && Number(targetId) !== Number(actorId) && puedeNombrar(actor, role.codigo)) {
      return this.assertTarget(await this.conNombramientos(actor), actorId, targetId, adds);
    }
    await this.assertOwnsAll(actor, { roleIds: [roleId] });
    return this.assertTarget(actor, actorId, targetId, adds);
  }

  /** La misma cuenta, contando como alcanzado lo que dan los roles que puede nombrar. */
  private async conNombramientos(actor: CuentaDeAcceso, db: Consultable = this.dataSource): Promise<CuentaDeAcceso> {
    const roleCodes = Object.values(NOMBRAMIENTOS)
      .flat()
      .filter((codigo) => puedeNombrar(actor, codigo));
    if (!roleCodes.length) return actor;
    const rows = (await db.query(GRANTED_SQL, [[], roleCodes, []])) as Array<{ codigo: string }>;
    return { ...actor, permisos: new Set([...actor.permisos, ...rows.map(({ codigo }) => codigo)]) };
  }

  /** Sumar un acceso propio a cualquiera es inofensivo; quitarlo exige alcanzar a esa cuenta. */
  private async assertTarget(actor: CuentaDeAcceso, actorId: string, targetId: unknown, adds: boolean): Promise<void> {
    if (!isIdentifier(targetId) || String(targetId) === actorId) return;
    if (adds && !(await this.account(targetId)).superUsuario) return;
    await this.assertCoversAccount(actor, targetId);
  }

  private async assertCoversAccount(
    actor: CuentaDeAcceso,
    targetId: unknown,
    db: Consultable = this.dataSource,
  ): Promise<void> {
    if (!isIdentifier(targetId)) return;
    const target = await leerCuentaDeAcceso(db, targetId);
    if (target.superUsuario) {
      throw new ForbiddenException('Solo un superusuario puede modificar la cuenta de otro superusuario.');
    }
    if (target.tieneUsuario && !coversAll(actor, target)) {
      throw new ForbiddenException('No puedes modificar la cuenta de alguien con más permisos que tú.');
    }
  }

  /**
   * El correo sirve para entrar, así que cambiarlo es tocar la cuenta aunque se haga desde la
   * ficha de la persona, del estudiante o del tutor. Los formularios devuelven la ficha
   * completa: solo cuenta lo que de verdad cambia.
   */
  private async assertPersonChange(
    actor: CuentaDeAcceso,
    actorId: string,
    idPersona: unknown,
    payload: Values,
    fromChild: boolean,
  ): Promise<void> {
    if (!isIdentifier(idPersona) || String(idPersona) === actorId) return;
    // En una ficha hija, `estado_registro` es el de la ficha y no el de la persona.
    const fields = PERSON_FIELDS.filter((name) => payload[name] !== undefined && !(fromChild && name === STATUS));
    if (!fields.length) return;
    const target = await this.account(idPersona);
    if (!target.tieneUsuario || (!target.superUsuario && coversAll(actor, target))) return;

    const [current] = (await this.dataSource.query(
      `SELECT nombres, apellidos, telefono, email, fecha_nacimiento::text, estado_registro
         FROM persona.persona WHERE id_persona = $1`,
      [idPersona],
    )) as Values[];
    const changes = (name: string) => normalize(name, payload[name]) !== normalize(name, current?.[name]);
    if (!fields.some((name) => (target.superUsuario || ACCOUNT_FIELDS.has(name)) && changes(name))) return;
    throw new ForbiddenException(
      target.superUsuario
        ? 'Solo un superusuario puede modificar los datos de otro superusuario.'
        : 'No puedes cambiar el correo ni el estado de alguien con más permisos que tú.',
    );
  }

  private async personOf(resource: ResourceConfig, field: (name: string) => unknown): Promise<unknown> {
    const [key] = resource.primaryKeys;
    const id = field(key);
    if (key === 'id_persona' || !isIdentifier(id)) return id;
    const table = `${resource.schema}.${resource.tableName}`;
    const rows = (await this.dataSource.query(`SELECT id_persona FROM ${table} WHERE ${key} = $1`, [id])) as Array<{
      id_persona: string;
    }>;
    return rows[0]?.id_persona;
  }

  private async assertOwnsAll(actor: CuentaDeAcceso, grant: Grant, db: Consultable = this.dataSource): Promise<void> {
    const rows = (await db.query(GRANTED_SQL, [
      (grant.roleIds ?? []).filter(isIdentifier).map(String),
      grant.roleCodes ?? [],
      (grant.permissionIds ?? []).filter(isIdentifier).map(String),
    ])) as Array<{ codigo: string }>;
    if (rows.some(({ codigo }) => !cubre(actor.permisos, codigo))) {
      throw new ForbiddenException('No puedes asignar un acceso que tú no tienes.');
    }
  }

  private denySuperUser(): never {
    throw new ForbiddenException('Solo un superusuario puede otorgar la marca de superusuario.');
  }
}

export const puedeNombrar = (actor: CuentaDeAcceso, rol: string): boolean =>
  [...actor.roles].some((propio) => NOMBRAMIENTOS[propio]?.includes(rol));

const STATUS = 'estado_registro';
const PERSON_FIELDS = ['nombres', 'apellidos', 'telefono', 'email', 'fecha_nacimiento', STATUS];
const ACCOUNT_FIELDS = new Set(['email', STATUS]);

const GOVERNED_TABLES = new Set([
  'persona.persona',
  'persona.persona_estudiante',
  'persona.persona_padre',
  'persona.persona_tutor',
  'persona.persona_usuario',
  'seguridad.usuario_rol',
  'seguridad.rol',
  'seguridad.rol_permiso',
  'seguridad.usuario_permiso',
  'seguridad.permiso',
]);

/** Lo que se quiere otorgar. Un código retirado dentro de un rol no concede nada. */
const GRANTED_SQL = `
  SELECT p.codigo
    FROM seguridad.rol r
    JOIN seguridad.rol_permiso rp ON rp.id_rol = r.id_rol
    JOIN seguridad.permiso p ON p.id_permiso = rp.id_permiso
   WHERE (r.id_rol = ANY($1::bigint[]) OR r.codigo = ANY($2::text[]))
     AND LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo'
  UNION
  SELECT codigo FROM seguridad.permiso WHERE id_permiso = ANY($3::bigint[])`;

const coversAll = (actor: CuentaDeAcceso, target: CuentaDeAcceso): boolean =>
  [...target.permisos].every((codigo) => cubre(actor.permisos, codigo));

function normalize(name: string, value: unknown): string {
  const text = String(value ?? '').trim();
  if (name === 'fecha_nacimiento') return text.slice(0, 10);
  return name === 'email' || name === STATUS ? text.toLowerCase() : text;
}

const isActive = (value: unknown): boolean => ['', 'activo'].includes(String(value ?? '').trim().toLowerCase());
const isExplicitlyTrue = (value: unknown): boolean => ['true', '1'].includes(String(value).trim().toLowerCase());

/** PostgreSQL acepta muchas formas de «verdadero» ('t', 'yes', 'on'...): solo pasa lo que es falso. */
function isExplicitlyFalse(value: unknown): boolean {
  return ['', 'false', '0'].includes(normalize(STATUS, value));
}

/**
 * PostgreSQL lee un mismo número escrito de muchas formas. Lo que esta regla no sepa
 * reconocer no se puede comprobar, así que se rechaza. Si falta, lo reclama la escritura.
 */
function assertPlainIdentifier(value: unknown): unknown {
  if (value === undefined || value === null || value === '' || isIdentifier(value)) return value;
  throw new BadRequestException('El identificador debe ser un número entero sin signos ni prefijos.');
}

function isIdentifier(value: unknown): value is string | number {
  return /^\d{1,19}$/.test(String(value ?? '').trim());
}
