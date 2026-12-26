import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { PermissionService } from '../../common/services/permission.service';
import { PersonaVisibleService } from '../../common/services/persona-visible.service';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { exigirFecha } from '../../common/utils/fecha-negocio.util';
import { toHttpDatabaseException } from '../../common/utils/database-error.util';
import { avisosDeCorreo } from '../personas/persona-base.util';

@Injectable()
export class AdministracionLifecycleService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly permissions: PermissionService,
    private readonly personas: PersonaVisibleService,
  ) {}

  async registrarEmpleado(payload: Record<string, unknown>, authUserId?: string) {
    await this.assertPermission(authUserId, 'ADMINISTRACION.EMPLEADO.REGISTRAR');
    try {
      const data = await this.dataSource.transaction((manager) => this.altaEmpleado(manager, payload, authUserId));
      return { success: true, message: 'Empleado registrado correctamente con persona base y ficha laboral.', data };
    } catch (error) {
      const httpException = toHttpDatabaseException(error);
      if (httpException) throw httpException;
      throw error;
    }
  }

  /** La misma alta dentro de la transacción de quien llama, que ya comprobó el permiso. */
  async altaEmpleado(manager: EntityManager, payload: Record<string, unknown>, authUserId?: string) {
    const persona = await this.resolverPersona(manager, payload, authUserId);
    const empleado = await this.insertEmpleado(manager, Number(persona.id_persona), this.extractEmpleadoPayload(payload), authUserId);
    return { persona, empleado, warnings: await avisosDeCorreo(manager, persona, { personas: this.personas, actor: authUserId }) };
  }

  private async assertPermission(authUserId: string | undefined, permissionCode: string): Promise<void> {
    if (!authUserId) return;
    const allowed = await this.permissions.hasPermission(String(authUserId), permissionCode);
    if (!allowed) throw new ForbiddenException('No tienes permiso para usar esta función.');
  }

  /** Con `id_persona` se da de alta a alguien que ya existe; sin él, se crea la persona. */
  private async resolverPersona(manager: EntityManager, payload: Record<string, unknown>, authUserId?: string) {
    const nested = payload.persona as Record<string, unknown> | undefined;
    const idPersona = this.optionalPositiveInt(nested?.id_persona ?? payload.id_persona);
    if (!idPersona) return this.insertPersona(manager, this.extractPersonaPayload(payload), authUserId);
    return this.personas.exigir(manager, idPersona, authUserId, { tambienInactiva: true });
  }

  private extractPersonaPayload(payload: Record<string, unknown>): Record<string, unknown> {
    const nested = payload.persona;
    const source = nested && typeof nested === 'object' && !Array.isArray(nested)
      ? nested as Record<string, unknown>
      : payload;
    return {
      nombres: this.requiredString(source.nombres ?? source.nombre, 'persona.nombres'),
      apellidos: this.optionalString(source.apellidos),
      telefono: this.optionalString(source.telefono),
      fecha_nacimiento: this.optionalDate(source.fecha_nacimiento, 'fecha_nacimiento'),
      email: this.optionalString(source.email),
    };
  }

  private extractEmpleadoPayload(payload: Record<string, unknown>): Record<string, unknown> {
    const nested = payload.empleado;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) return nested as Record<string, unknown>;
    return payload;
  }

  private async insertPersona(manager: EntityManager, persona: Record<string, unknown>, authUserId?: string): Promise<Record<string, unknown>> {
    const rows = await manager.query(
      `INSERT INTO persona.persona
        (nombres, apellidos, telefono, fecha_nacimiento, email, estado_registro, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, 'Activo', $6)
       RETURNING *`,
      [persona.nombres, persona.apellidos || null, persona.telefono || null, persona.fecha_nacimiento || null, persona.email || null, authUserId || null],
    ) as Record<string, unknown>[];
    return rows[0];
  }

  private async insertEmpleado(manager: EntityManager, idPersona: number, payload: Record<string, unknown>, authUserId?: string): Promise<Record<string, unknown>> {
    const fechaIngreso = exigirFecha(this.requiredString(payload.fecha_ingreso, 'empleado.fecha_ingreso'), 'fecha_ingreso');
    const tipoContrato = (this.optionalString(payload.tipo_contrato) || 'INDEFINIDO').toUpperCase();
    const jornada = (this.optionalString(payload.jornada) || 'FULL_TIME').toUpperCase();
    const idSucursal = this.optionalPositiveInt(payload.id_sucursal);

    const rows = await manager.query(
      `INSERT INTO administracion.empleado
        (id_persona, fecha_ingreso, fecha_salida, tipo_contrato, jornada, email_corporativo,
         telefono_corporativo, id_sucursal, estado_registro, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Activo', $9)
       RETURNING *`,
      [
        idPersona,
        fechaIngreso,
        this.optionalDate(payload.fecha_salida, 'fecha_salida') || null,
        tipoContrato,
        jornada,
        this.optionalString(payload.email_corporativo) || null,
        this.optionalString(payload.telefono_corporativo) || null,
        idSucursal || null,
        authUserId || null,
      ],
    ) as Record<string, unknown>[];
    return rows[0];
  }

  private requiredString(value: unknown, label: string): string {
    const text = this.optionalString(value);
    if (!text) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `${label} es obligatorio.`, {
        code: 'DATO_OBLIGATORIO',
        field: label.replace(/^.*\./, ''),
      });
    }
    return text;
  }

  private optionalDate(value: unknown, label: string): string | undefined {
    const text = this.optionalString(value);
    return text ? exigirFecha(text.slice(0, 10), label) : undefined;
  }

  private optionalString(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const text = String(value).trim();
    return text.length > 0 ? text : undefined;
  }

  private optionalPositiveInt(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
    return parsed;
  }
}
