import { DataSource } from 'typeorm';
import { isFoto } from '../../common/guards/in-memory-rate-limit.guard';
import { FotosService, tipoDeImagen } from './fotos.service';

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 1)]);
const ID = '6f0c2a52-2a53-4b6e-9a8f-0d1f5a1f0b11';

describe('fotos de productos', () => {
  const query = jest.fn();
  const fotos = new FotosService({ query } as unknown as DataSource);
  beforeEach(() => query.mockReset());

  it('reconoce la imagen por su contenido', () => {
    expect(tipoDeImagen(JPG)).toBe('image/jpeg');
    expect(tipoDeImagen(Buffer.from('RIFF0000WEBPVP8 ', 'latin1'))).toBe('image/webp');
    expect(tipoDeImagen(Buffer.from('<svg onload="x()">'))).toBeNull();
    expect(tipoDeImagen(Buffer.alloc(0))).toBeNull();
  });

  it('guarda y devuelve la dirección', async () => {
    query.mockResolvedValue([{ id_foto: ID }]);
    const { data } = await fotos.guardar(JPG.toString('base64'), 7);
    expect(data.url).toBe(`/api/inventario/fotos/${ID}`);
    expect(query.mock.calls[0][1]).toEqual(['image/jpeg', JPG, 7]);
  });

  it('no guarda lo que no es una foto ni lo que pesa demasiado', async () => {
    await expect(fotos.guardar(Buffer.from('<html>').toString('base64'))).rejects.toThrow(/no se puede usar/);
    await expect(fotos.guardar('no es base64 !')).rejects.toThrow(/no se puede usar/);
    await expect(fotos.guardar(Buffer.concat([JPG, Buffer.alloc(600_000)]).toString('base64'))).rejects.toThrow(/pesa/);
    expect(query).not.toHaveBeenCalled();
  });

  it('un id inventado no llega a la base', async () => {
    await expect(fotos.buscar("1' OR 1=1")).rejects.toThrow(/no existe/);
    expect(query).not.toHaveBeenCalled();
  });

  it('solo ver una foto queda fuera del límite de uso', () => {
    expect(isFoto('GET', `/api/inventario/fotos/${ID}`)).toBe(true);
    expect(isFoto('POST', '/api/inventario/fotos')).toBe(false);
    expect(isFoto('GET', '/api/inventario/bien')).toBe(false);
  });
});
