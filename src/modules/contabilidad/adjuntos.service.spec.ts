import { DataSource } from 'typeorm';
import { AdjuntosService, tipoDeAdjunto } from './adjuntos.service';

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 1)]);
const PDF = Buffer.from('%PDF-1.7 contenido');
const ID = '6f0c2a52-2a53-4b6e-9a8f-0d1f5a1f0b11';

describe('comprobantes', () => {
  const query = jest.fn();
  const adjuntos = new AdjuntosService({ query } as unknown as DataSource);
  beforeEach(() => query.mockReset());

  it('reconoce fotos y PDF por su contenido', () => {
    expect(tipoDeAdjunto(JPG)).toBe('image/jpeg');
    expect(tipoDeAdjunto(PDF)).toBe('application/pdf');
    expect(tipoDeAdjunto(Buffer.from('<html><script>'))).toBeNull();
  });

  it('guarda y devuelve la dirección', async () => {
    query.mockResolvedValue([{ id_adjunto: ID }]);
    const { data } = await adjuntos.guardar(PDF, 7);
    expect(data).toEqual({
      id: ID,
      url: `/api/contabilidad/adjuntos/${ID}`,
      tipo: 'application/pdf',
      bytes: PDF.length,
    });
    expect(query.mock.calls[0][1]).toEqual(['application/pdf', PDF, 7]);
  });

  it('rechaza lo que no es foto ni PDF, y el envío sin archivo', async () => {
    await expect(adjuntos.guardar(Buffer.from('<html>'))).rejects.toThrow(/foto o un PDF/);
    await expect(adjuntos.guardar(undefined)).rejects.toThrow(/foto o un PDF/);
    expect(query).not.toHaveBeenCalled();
  });

  it('un id inventado no llega a la base', async () => {
    await expect(adjuntos.buscar("1' OR 1=1")).rejects.toThrow(/no existe/);
    expect(query).not.toHaveBeenCalled();
  });
});
