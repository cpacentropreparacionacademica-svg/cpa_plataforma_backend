import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { tipoDeImagen } from '../inventario/fotos.service';

export interface Adjunto {
  tipo: string;
  contenido: Buffer;
}

export const ADJUNTO_MAXIMO_BYTES = 5 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** El tipo sale del contenido, no del nombre ni de lo que declare el navegador. */
export function tipoDeAdjunto(contenido: Buffer): string | null {
  return contenido.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : tipoDeImagen(contenido);
}

/** Comprobantes, en la misma base que lo demás. */
@Injectable()
export class AdjuntosService {
  constructor(private readonly dataSource: DataSource) {}

  async guardar(contenido: Buffer | undefined, usuario?: number | string) {
    const tipo = contenido ? tipoDeAdjunto(contenido) : null;
    if (!contenido || !tipo) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, 'Ese archivo no se puede usar. Prueba con una foto o un PDF.', {
        code: 'DATO_INVALIDO',
        field: 'archivo',
      });
    }
    const [{ id_adjunto }] = (await this.dataSource.query(
      `INSERT INTO contabilidad.adjunto (tipo, contenido, id_usuario_creador) VALUES ($1, $2, $3) RETURNING id_adjunto`,
      [tipo, contenido, usuario ?? null],
    )) as Array<{ id_adjunto: string }>;
    return {
      success: true,
      message: 'Comprobante guardado.',
      data: { id: id_adjunto, url: `/api/contabilidad/adjuntos/${id_adjunto}`, tipo, bytes: contenido.length },
    };
  }

  async buscar(id: string): Promise<Adjunto> {
    const [adjunto] = UUID.test(id)
      ? ((await this.dataSource.query(`SELECT tipo, contenido FROM contabilidad.adjunto WHERE id_adjunto = $1`, [
          id,
        ])) as Adjunto[])
      : [];
    if (adjunto) return adjunto;
    throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'Ese comprobante no existe.', { code: 'NO_ENCONTRADO' });
  }
}
