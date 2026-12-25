import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';

const FICHAS: Record<string, { id: string; desde: string }> = {
  estudiante: { id: 'f.id_persona', desde: 'persona.persona_estudiante' },
  tutor: { id: 'f.id_tutor', desde: 'persona.persona_tutor' },
};

/** Para elegir a quién cobrar o pagar sin abrir su ficha: solo número y nombre. */
@Injectable()
export class SelectorPersonasService {
  constructor(private readonly dataSource: DataSource) {}

  async buscar(query: Record<string, unknown>) {
    const tipo = String(query.tipo ?? '');
    if (!Object.prototype.hasOwnProperty.call(FICHAS, tipo)) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, 'tipo debe ser estudiante o tutor.', {
        code: 'PARAMETRO_INVALIDO',
        field: 'tipo',
      });
    }
    const { limit, offset } = leerPaginacion(query);
    const search = typeof query.search === 'string' ? query.search.trim().slice(0, 80) : '';
    const data: unknown = await this.dataSource.query(
      `SELECT ${FICHAS[tipo].id} AS id, CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre
         FROM ${FICHAS[tipo].desde} f JOIN persona.persona p ON p.id_persona = f.id_persona
        WHERE f.estado_registro IS NOT FALSE AND LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo'
          AND ($1 = '' OR strpos(LOWER(CONCAT_WS(' ', p.nombres, p.apellidos)), LOWER($1)) > 0)
        ORDER BY 2, 1 LIMIT $2 OFFSET $3`,
      [search, limit, offset],
    );
    return { success: true, message: 'Personas encontradas.', data, limit, offset };
  }
}
