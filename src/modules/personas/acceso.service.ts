import { BadRequestException, ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { cubre, PERMISOS } from '../../common/permisos/permisos.catalogo';
import { leerCuentaDeAcceso } from '../../common/permisos/permisos-efectivos';
import { avisosDeSeparacion, ROL_TUTOR } from '../../common/permisos/roles.catalogo';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { assertPasswordPolicy, generateTemporaryPassword } from '../../common/security/password-policy';
import { GrantPolicyService, puedeNombrar } from '../../common/services/grant-policy.service';
import { PermissionService } from '../../common/services/permission.service';
import { textoBuscado } from '../../common/repositories/busqueda-persona';
import { PersonaVisibleService } from '../../common/services/persona-visible.service';
import { toHttpDatabaseException } from '../../common/utils/database-error.util';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';
import { sinTildes } from '../../common/utils/sql.util';
import { CrearAccesoDto, NOMBRE_USUARIO } from './dto/acceso.dto';

type Fila = Record<string, unknown>;

export interface NuevoUsuario {
  idPersona: string;
  nombreUsuario: string;
  /** Sin clave se genera una temporal y se devuelve una sola vez. */
  clave?: string;
  tipoUsuario?: string;
  superUsuario?: boolean;
  roles: string[];
}

const ACTIVO = (alias: string) => `LOWER(COALESCE(${alias}.estado_registro, 'activo')) = 'activo'`;

/** Cuentas de usuario sobre fichas que ya existen. Una persona, una ficha, un usuario. */
@Injectable()
export class AccesoService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly passwords: PasswordHasherService,
    private readonly grants: GrantPolicyService,
    private readonly permissions: PermissionService,
    private readonly personas: PersonaVisibleService,
  ) {}

  /** Da acceso a un tutor, a un empleado o a cualquier persona ya registrada. */
  async crear(dto: CrearAccesoDto, actorId?: string) {
    const elegidas = [dto.id_tutor, dto.id_empleado, dto.id_persona].filter(Boolean);
    if (elegidas.length !== 1) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, 'Elige una sola ficha: de tutor, de empleado o de persona.', {
        code: 'DATO_INVALIDO',
        fields: ['id_tutor', 'id_empleado', 'id_persona'],
      });
    }
    const roles = dto.roles?.length ? dto.roles : dto.id_tutor ? [ROL_TUTOR] : [];
    if (!roles.length) {
      throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'Elige al menos un rol para este acceso.', {
        code: 'DATO_OBLIGATORIO',
        field: 'roles',
      });
    }
    const data = await this.enTransaccion(async (manager) => {
      const idPersona = await this.personaDeLaFicha(manager, dto);
      // Una ficha de tutor o empleado sale de los candidatos, que esta función ya muestra.
      await this.personas.exigir(manager, idPersona, (await this.esCandidato(manager, idPersona)) ? undefined : actorId);
      return this.crearUsuario(manager, { idPersona, nombreUsuario: dto.nombre_usuario, roles }, actorId);
    });
    return {
      success: true,
      message: 'Acceso creado. Entrega la clave temporal en persona: no se volverá a mostrar.',
      data,
    };
  }

  /** Alta de la cuenta dentro de la transacción de quien llama. La clave siempre es temporal. */
  async crearUsuario(manager: EntityManager, nuevo: NuevoUsuario, actorId?: string) {
    if (!NOMBRE_USUARIO.formato.test(nuevo.nombreUsuario)) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, NOMBRE_USUARIO.mensaje, {
        code: 'DATO_INVALIDO',
        field: 'nombre_usuario',
      });
    }
    const [existente] = (await manager.query(
      `SELECT nombre_usuario FROM persona.persona_usuario WHERE id_persona = $1`,
      [nuevo.idPersona],
    )) as Fila[];
    if (existente) {
      const veUsuarios =
        !actorId || (await this.permissions.hasPermission(actorId, 'PERSONAS.PERSONA_USUARIO.READ', manager));
      throw new ErrorNegocio(
        HttpStatus.CONFLICT,
        veUsuarios
          ? `Esta persona ya tiene acceso con el usuario ${String(existente.nombre_usuario)}.`
          : 'Esta persona ya tiene acceso.',
        { code: 'YA_TIENE_ACCESO' },
      );
    }
    if (nuevo.clave) assertPasswordPolicy(nuevo.clave, nuevo.nombreUsuario);
    const temporal = nuevo.clave ? undefined : generateTemporaryPassword();
    await this.grants.assertCanCreateUser(actorId, nuevo.superUsuario ?? false, nuevo.roles, manager);

    const [usuario] = (await manager.query(
      `INSERT INTO persona.persona_usuario
         (id_persona, nombre_usuario, contrasena_hash, tipo_usuario, estado_registro, es_super_usuario,
          debe_cambiar_contrasena, id_usuario_creador)
       VALUES ($1, $2, $3, $4, 'Activo', $5, true, $6)
       RETURNING id_persona, nombre_usuario, tipo_usuario, estado_registro, es_super_usuario,
                 debe_cambiar_contrasena, fecha_registro`,
      [
        nuevo.idPersona,
        nuevo.nombreUsuario,
        await this.passwords.hash(nuevo.clave ?? (temporal as string)),
        nuevo.tipoUsuario || 'USUARIO_INTERNO',
        nuevo.superUsuario ?? false,
        actorId ?? null,
      ],
    )) as Fila[];
    const roles = await this.dejarRoles(manager, nuevo.idPersona, nuevo.roles, actorId);
    return { ...usuario, ...roles, ...(temporal ? { clave_temporal: temporal } : {}) };
  }

  async cambiarRoles(idPersona: string, roles: string[], actorId?: string) {
    if (idPersona === actorId) throw new ForbiddenException('No puedes cambiar tus propios roles.');
    const data = await this.enTransaccion(async (manager) => {
      const [usuario] = (await manager.query(
        `SELECT id_persona, nombre_usuario FROM persona.persona_usuario WHERE id_persona = $1 FOR UPDATE`,
        [idPersona],
      )) as Fila[];
      if (!usuario) {
        throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'Esta persona no tiene usuario.', { code: 'NO_ENCONTRADO' });
      }
      await this.grants.assertCanSetRoles(actorId, idPersona, roles, manager);
      return { ...usuario, ...(await this.dejarRoles(manager, idPersona, roles, actorId)) };
    });
    return { success: true, message: 'Roles actualizados.', data };
  }

  /** Roles activos, y cuáles puede dar quien pregunta. */
  async rolesAsignables(actorId: string) {
    const [actor, roles] = await Promise.all([
      leerCuentaDeAcceso(this.dataSource, actorId),
      this.dataSource.query(
        `SELECT r.id_rol, r.codigo, r.nombre, r.descripcion, r.clase,
                ARRAY(SELECT p.codigo FROM seguridad.rol_permiso rp JOIN seguridad.permiso p USING (id_permiso)
                       WHERE rp.id_rol = r.id_rol AND ${ACTIVO('p')} ORDER BY 1) AS permisos
           FROM seguridad.rol r WHERE ${ACTIVO('r')}
          ORDER BY array_position(ARRAY['OPERATIVO', 'PERSONALIZADO', 'HEREDADO'], r.clase), r.nombre`,
      ) as Promise<Array<Fila & { permisos: string[] }>>,
    ]);
    return {
      success: true,
      message: 'Roles obtenidos.',
      data: roles.map(({ permisos: delRol, ...rol }) => ({
        ...rol,
        permisos: delRol.map((codigo) => ({ codigo, descripcion: PERMISOS.get(codigo)?.descripcion ?? codigo })),
        asignable:
          actor.superUsuario ||
          puedeNombrar(actor, String(rol.codigo)) ||
          delRol.every((codigo) => cubre(actor.permisos, codigo)),
      })),
    };
  }

  /** Tutores y empleados activos que todavía no tienen usuario. */
  async candidatos(query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const busqueda = textoBuscado(query.search);
    const desde = `
      FROM persona.persona p
      LEFT JOIN persona.persona_tutor t ON t.id_persona = p.id_persona AND t.estado_registro IS NOT FALSE
      LEFT JOIN administracion.empleado e ON e.id_persona = p.id_persona AND ${ACTIVO('e')}
     WHERE ${ACTIVO('p')} AND (t.id_tutor IS NOT NULL OR e.id_empleado IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM persona.persona_usuario u WHERE u.id_persona = p.id_persona)
       AND ($1 = '' OR strpos(${sinTildes(`CONCAT_WS(' ', p.nombres, p.apellidos)`)}, ${sinTildes('$1')}) > 0)`;
    const [[{ total }], filas] = (await Promise.all([
      this.dataSource.query(`SELECT COUNT(*)::int AS total ${desde}`, [busqueda]),
      this.dataSource.query(
        `SELECT p.id_persona, CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre, t.id_tutor, e.id_empleado
         ${desde} ORDER BY 2, 1 LIMIT $2 OFFSET $3`,
        [busqueda, limit, offset],
      ),
    ])) as [Array<{ total: number }>, Fila[]];
    return { success: true, message: 'Fichas sin acceso.', data: filas, total, limit, offset };
  }

  private async esCandidato(manager: EntityManager, idPersona: string): Promise<boolean> {
    const fichas = (await manager.query(
      `SELECT 1 FROM persona.persona_tutor WHERE id_persona = $1 AND estado_registro IS NOT FALSE
        UNION ALL SELECT 1 FROM administracion.empleado e WHERE id_persona = $1 AND ${ACTIVO('e')} LIMIT 1`,
      [idPersona],
    )) as unknown[];
    return fichas.length > 0;
  }

  private async personaDeLaFicha(manager: EntityManager, dto: CrearAccesoDto): Promise<string> {
    if (dto.id_persona) return dto.id_persona;
    const [campo, consulta, id] = dto.id_tutor
      ? [
          'id_tutor',
          `SELECT id_persona FROM persona.persona_tutor WHERE id_tutor = $1 AND estado_registro IS NOT FALSE`,
          dto.id_tutor,
        ]
      : [
          'id_empleado',
          `SELECT id_persona FROM administracion.empleado e WHERE id_empleado = $1 AND ${ACTIVO('e')}`,
          dto.id_empleado,
        ];
    const [ficha] = (await manager.query(consulta as string, [id])) as Array<{ id_persona: string }>;
    if (ficha) return ficha.id_persona;
    throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'La ficha elegida no existe o está desactivada.', {
      code: 'REFERENCIA_INEXISTENTE',
      field: campo as string,
    });
  }

  /**
   * Deja a la persona exactamente con estos roles. También en un alta: un rol que alguien
   * hubiera anotado antes de existir el usuario no debe activarse sin que nadie lo decida.
   */
  private async dejarRoles(manager: EntityManager, idPersona: string, roles: string[], actorId?: string) {
    if (
      roles.length &&
      actorId &&
      !(await this.permissions.hasPermission(actorId, 'SISTEMA.USUARIOS.ASIGNAR_ROL', manager))
    ) {
      throw new ForbiddenException('No tienes permiso para asignar roles.');
    }
    const conocidos = (await manager.query(
      `SELECT r.id_rol, r.codigo FROM seguridad.rol r WHERE r.codigo = ANY($1::text[]) AND ${ACTIVO('r')}`,
      [roles],
    )) as Array<{ id_rol: string; codigo: string }>;
    const desconocido = roles.find((codigo) => !conocidos.some((rol) => rol.codigo === codigo));
    if (desconocido) {
      throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, `El rol «${desconocido}» no existe o no está activo.`, {
        code: 'OPCION_NO_VALIDA',
        field: 'roles',
      });
    }
    const ids = conocidos.map((rol) => rol.id_rol);
    await manager.query(
      `UPDATE seguridad.usuario_rol ur
          SET estado_registro = 'Inactivo', fecha_modificacion = NOW(), id_usuario_modificacion = $3
        WHERE ur.id_persona = $1 AND ur.id_rol <> ALL ($2::bigint[]) AND ${ACTIVO('ur')}`,
      [idPersona, ids, actorId ?? null],
    );
    await manager.query(
      `INSERT INTO seguridad.usuario_rol (id_persona, id_rol, estado_registro, id_usuario_creador)
       SELECT $1, unnest($2::bigint[]), 'Activo', $3
       ON CONFLICT (id_persona, id_rol) DO UPDATE
         SET estado_registro = 'Activo', fecha_modificacion = NOW(), id_usuario_modificacion = $3
       WHERE LOWER(COALESCE(seguridad.usuario_rol.estado_registro, 'activo')) <> 'activo'`,
      [idPersona, ids, actorId ?? null],
    );
    const { permisos } = await leerCuentaDeAcceso(manager, idPersona);
    return { roles: conocidos.map((rol) => rol.codigo).sort(), avisos: avisosDeSeparacion(permisos) };
  }

  private async enTransaccion<T>(trabajo: (manager: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction(trabajo);
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
  }
}

/** `roles` puede llegar con los nombres que ya usaba el alta de usuario. */
export function leerRoles(payload: Record<string, unknown>): string[] {
  const roles = payload.roles ?? payload.codigos_roles ?? payload.roles_codigo ?? [];
  if (!Array.isArray(roles)) throw new BadRequestException('roles debe ser una lista de códigos.');
  return [...new Set(roles.map((rol) => String(rol).trim()).filter(Boolean))];
}
