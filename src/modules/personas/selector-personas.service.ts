import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { textoBuscado } from '../../common/repositories/busqueda-persona';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';
import { sinTildes } from '../../common/utils/sql.util';

interface Lista {
  id: string;
  nombre: string;
  desde: string;
}
const PERSONA = `CONCAT_WS(' ', p.nombres, p.apellidos)`;
const activo = (alias: string) => `LOWER(COALESCE(${alias}.estado_registro::text, 'activo')) IN ('activo', 'true')`;
const ficha = (tabla: string, id: string): Lista => ({
  id,
  nombre: PERSONA,
  desde: `${tabla} f JOIN persona.persona p ON p.id_persona = f.id_persona AND ${activo('p')}`,
});
const lista = (tabla: string, id: string, nombre: string): Lista => ({ id, nombre, desde: `${tabla} f` });

const LISTAS: Record<string, Lista> = {
  estudiante: ficha('persona.persona_estudiante', 'f.id_persona'),
  tutor: ficha('persona.persona_tutor', 'f.id_tutor'),
  empleado: ficha('administracion.empleado', 'f.id_empleado'),
  proveedor: lista('persona.proveedor', 'f.id_proveedor', 'f.nombre_proveedor'),
  sucursal: lista('infraestructura.sucursal', 'f.id_sucursal', 'f.nombre'),
  tienda: lista('infraestructura.tienda', 'f.id_tienda', 'f.nombre'),
  unidad_educativa: lista('persona.unidad_educativa', 'f.id_unidad_educativa', 'f.nombre'),
  aula: {
    id: 'f.id_espacio',
    nombre: `COALESCE(NULLIF(f.nombre, ''), 'Aula ' || f.id_espacio)`,
    desde: `(SELECT * FROM infraestructura.espacio WHERE tipo = 'AULA') f`,
  },
  materia: lista(
    'servicios_educativos.materia_tree',
    'f.id_tree',
    `CONCAT_WS(' · ', NULLIF(f.nombre, ''), NULLIF(f.tema, ''), NULLIF(f.subtema, ''))`,
  ),
  producto: lista('inventario.bien', 'f.id_bien', 'f.nombre'),
  producto_educativo: lista('servicios_educativos.producto_educativo', 'f.id_producto_educativo', 'f.nombre'),
};

/** Para elegir en un formulario sin abrir la ficha: solo número y nombre. */
@Injectable()
export class SelectorPersonasService {
  constructor(private readonly dataSource: DataSource) {}

  async buscar(query: Record<string, unknown>) {
    const tipo = String(query.tipo ?? '');
    if (!Object.prototype.hasOwnProperty.call(LISTAS, tipo)) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `tipo debe ser uno de: ${Object.keys(LISTAS).join(', ')}.`, {
        code: 'PARAMETRO_INVALIDO',
        field: 'tipo',
      });
    }
    const { limit, offset } = leerPaginacion(query);
    const search = textoBuscado(query.search);
    const { id, nombre, desde } = LISTAS[tipo];
    const data: unknown = await this.dataSource.query(
      `SELECT ${id} AS id, ${nombre} AS nombre FROM ${desde}
        WHERE ${activo('f')} AND ($1 = '' OR strpos(${sinTildes(nombre)}, ${sinTildes('$1')}) > 0)
        ORDER BY 2, 1 LIMIT $2 OFFSET $3`,
      [search, limit, offset],
    );
    return { success: true, message: 'Opciones encontradas.', data, limit, offset };
  }
}
