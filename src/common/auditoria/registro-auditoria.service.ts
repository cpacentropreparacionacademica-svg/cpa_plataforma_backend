import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** Hechos que no son un cambio en una tabla. Los cambios los anotan los triggers. */
export type EventoAuditoria = 'INGRESO_FALLIDO' | 'EXPORTAR';

@Injectable()
export class RegistroAuditoriaService {
  constructor(private readonly dataSource: DataSource) {}

  /** `detalle` no debe llevar claves ni lo que alguien escribió al intentar entrar. */
  async evento(accion: EventoAuditoria, tabla: string, registro?: string | null, detalle?: Record<string, unknown>) {
    await this.dataSource.query(`SELECT seguridad.fn_auditoria_agregar($1, $2, $3, NULL, NULL, $4::jsonb)`, [
      accion,
      tabla,
      registro ?? null,
      detalle ? JSON.stringify(detalle) : null,
    ]);
  }
}
