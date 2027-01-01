import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';

export interface Foto {
  tipo: string;
  contenido: Buffer;
}

const MAXIMO_BYTES = 512 * 1024;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** El tipo sale de los primeros bytes, no de lo que diga quien la envía: se sirve sin pedir sesión. */
export function tipoDeImagen(contenido: Buffer): string | null {
  if (contenido.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (contenido.subarray(0, 8).equals(PNG)) return 'image/png';
  const marca = contenido.subarray(0, 4).toString('latin1') + contenido.subarray(8, 12).toString('latin1');
  return marca === 'RIFFWEBP' ? 'image/webp' : null;
}

/** Fotos de productos, en la misma base que lo demás. */
@Injectable()
export class FotosService {
  constructor(private readonly dataSource: DataSource) {}

  /** Recibe la imagen en base64, ya achicada por la web, y devuelve la dirección que va en el producto. */
  async guardar(imagen: string, usuario?: number | string) {
    const contenido = BASE64.test(imagen) ? Buffer.from(imagen, 'base64') : Buffer.alloc(0);
    const tipo = tipoDeImagen(contenido);
    if (!tipo) throw noSirve('Esa imagen no se puede usar. Prueba con una foto JPG o PNG.');
    if (contenido.length > MAXIMO_BYTES) throw noSirve('La foto pesa demasiado. Prueba con otra.');
    const [{ id_foto }] = (await this.dataSource.query(
      `INSERT INTO inventario.foto (tipo, contenido, id_usuario_creador) VALUES ($1, $2, $3) RETURNING id_foto`,
      [tipo, contenido, usuario ?? null],
    )) as Array<{ id_foto: string }>;
    return { success: true, message: 'Foto guardada.', data: { url: `/api/inventario/fotos/${id_foto}` } };
  }

  async buscar(id: string): Promise<Foto> {
    const [foto] = UUID.test(id)
      ? ((await this.dataSource.query(`SELECT tipo, contenido FROM inventario.foto WHERE id_foto = $1`, [id])) as Foto[])
      : [];
    if (foto) return foto;
    throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'Esa foto no existe.', { code: 'NO_ENCONTRADO' });
  }
}

const noSirve = (mensaje: string) =>
  new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, { code: 'DATO_INVALIDO', field: 'imagen' });
