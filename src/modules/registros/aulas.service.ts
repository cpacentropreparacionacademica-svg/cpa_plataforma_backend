import { HttpStatus, Injectable } from '@nestjs/common';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { Cuerpo } from './dominio/cuerpo';
import { activo, comparable, Fila, RegistroService, Tarea } from './registro.service';

const TIPOS = ['TEORIA', 'LABORATORIO', 'COMPUTACION', 'MULTIUSO'] as const;

/** Un aula en su edificio. Los códigos de edificio y sucursal los pone el sistema. */
@Injectable()
export class AulasService {
  constructor(private readonly registro: RegistroService) {}

  async registrar(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('aula', datos, solicitud, async (tarea, cuerpo) => {
      const nombre = cuerpo.textoObligatorio('nombre', 100, 'Escribe el nombre del aula.');
      const tipo = cuerpo.opcion('tipo_aula', TIPOS) ?? 'TEORIA';
      const capacidad = cuerpo.entero('capacidad', 1, 2000);
      const piso = cuerpo.entero('piso', 0, 100);
      await this.registro.deAUno(tarea, 'aulas y edificios');
      const edificio = await this.edificio(tarea, cuerpo);
      const [igual] = (await tarea.manager.query(
        `SELECT 1 FROM infraestructura.espacio e
          WHERE e.id_edificio = $1 AND ${comparable('e.nombre')} = ${comparable('$2::text')} AND ${activo('e')}`,
        [edificio.id_edificio, nombre],
      )) as Fila[];
      if (igual)
        throw cuerpo.error(
          'nombre',
          `${edificio.nombre} ya tiene un aula con ese nombre.`,
          'YA_EXISTE',
          HttpStatus.CONFLICT,
        );
      const [aula] = (await tarea.manager.query(
        `INSERT INTO infraestructura.espacio (id_edificio, tipo, tipo_aula, nombre, capacidad, piso, id_usuario_creador)
         VALUES ($1, 'AULA', $2, $3, $4, $5, $6) RETURNING id_espacio`,
        [edificio.id_edificio, tipo, nombre, capacidad, piso, tarea.actor ?? null],
      )) as Fila[];
      return { id_espacio: String(aula.id_espacio), nombre, edificio: edificio.nombre };
    });
    return { success: true, message: `${data.nombre} quedó registrada en ${data.edificio}.`, data };
  }

  private async edificio(tarea: Tarea, cuerpo: Cuerpo): Promise<Fila> {
    const elegido = cuerpo.id('id_edificio');
    if (elegido) {
      const [fila] = (await tarea.manager.query(
        `SELECT id_edificio, nombre FROM infraestructura.edificio e WHERE id_edificio = $1 AND ${activo('e')}`,
        [elegido],
      )) as Fila[];
      if (fila) return fila;
      throw this.noDisponible(cuerpo, 'id_edificio', 'El edificio elegido');
    }
    const nuevo = cuerpo.parte('edificio') ?? cuerpo.falta('id_edificio', 'Elige el edificio o agrega uno.');
    const nombre = nuevo.textoObligatorio('nombre', 100, 'Escribe el nombre del edificio.');
    const direccion = nuevo.texto('direccion', 200);
    await this.registro.exigir(tarea, 'INFRAESTRUCTURA.EDIFICIO.CREATE', 'agregar edificios');
    const sucursal = await this.sucursal(tarea, nuevo);
    const [igual] = (await tarea.manager.query(
      `SELECT 1 FROM infraestructura.edificio e
        WHERE e.id_sucursal = $1 AND ${comparable('e.nombre')} = ${comparable('$2::text')} AND ${activo('e')}`,
      [sucursal, nombre],
    )) as Fila[];
    if (igual)
      throw nuevo.error('nombre', 'Ese edificio ya existe. Elígelo de la lista.', 'YA_EXISTE', HttpStatus.CONFLICT);
    const [fila] = (await tarea.manager.query(
      `WITH n AS (SELECT nextval(pg_get_serial_sequence('infraestructura.edificio', 'id_edificio')) AS id)
       INSERT INTO infraestructura.edificio (id_edificio, id_sucursal, codigo, nombre, direccion_linea1, id_usuario_creador)
       SELECT id, $1, 'EDI-' || id, $2, $3, $4 FROM n RETURNING id_edificio, nombre`,
      [sucursal, nombre, direccion, tarea.actor ?? null],
    )) as Fila[];
    return fila;
  }

  private async sucursal(tarea: Tarea, cuerpo: Cuerpo): Promise<unknown> {
    const elegida = cuerpo.id('id_sucursal');
    const nombre = cuerpo.texto('sucursal', 120);
    if (elegida || !nombre) {
      if (!elegida) cuerpo.falta('id_sucursal', 'Elige la sucursal o agrega una.');
      const [fila] = (await tarea.manager.query(
        `SELECT id_sucursal FROM infraestructura.sucursal s WHERE id_sucursal = $1 AND ${activo('s')}`,
        [elegida],
      )) as Fila[];
      if (fila) return fila.id_sucursal;
      throw this.noDisponible(cuerpo, 'id_sucursal', 'La sucursal elegida');
    }
    await this.registro.exigir(tarea, 'INFRAESTRUCTURA.SUCURSAL.CREATE', 'agregar sucursales');
    const [igual] = (await tarea.manager.query(
      `SELECT 1 FROM infraestructura.sucursal s WHERE ${comparable('s.nombre')} = ${comparable('$1::text')} AND ${activo('s')}`,
      [nombre],
    )) as Fila[];
    if (igual)
      throw cuerpo.error('sucursal', 'Esa sucursal ya existe. Elígela de la lista.', 'YA_EXISTE', HttpStatus.CONFLICT);
    const [creada] = (await tarea.manager.query(
      `WITH n AS (SELECT nextval(pg_get_serial_sequence('infraestructura.sucursal', 'id_sucursal')) AS id)
       INSERT INTO infraestructura.sucursal (id_sucursal, codigo, nombre, id_usuario_creador)
       SELECT id, 'SUC-' || id, $1, $2 FROM n RETURNING id_sucursal`,
      [nombre, tarea.actor ?? null],
    )) as Fila[];
    return creada.id_sucursal;
  }

  private noDisponible(cuerpo: Cuerpo, campo: string, que: string) {
    return cuerpo.error(
      campo,
      `${que} ya no está disponible.`,
      'REFERENCIA_INEXISTENTE',
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
