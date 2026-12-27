import { createServer, Http2Server } from 'http2';
import { AddressInfo, Socket } from 'net';
import { Transporte } from '../../src/modules/avisos/envio/transporte';

/** Contra un servidor de esta misma máquina: nada sale a internet. */
describe('Transporte', () => {
  let servidor: Http2Server;
  let base: string;
  let conexiones = 0;
  const recibido: Array<{ ruta?: string; tema?: unknown; cuerpo: string }> = [];
  const transporte = new Transporte();

  beforeAll(async () => {
    servidor = createServer((pedido, respuesta) => {
      let cuerpo = '';
      pedido.on('data', (parte: Buffer) => (cuerpo += parte.toString()));
      pedido.on('end', () => {
        recibido.push({ ruta: pedido.url, tema: pedido.headers['apns-topic'], cuerpo });
        if (pedido.url === '/3/device/ocupado') respuesta.writeHead(429, { 'retry-after': '90' });
        else respuesta.writeHead(pedido.url === '/3/device/baja' ? 410 : 200);
        respuesta.end(pedido.url === '/3/device/baja' ? '{"reason":"Unregistered"}' : '');
      });
    });
    servidor.on('session', () => (conexiones += 1));
    await new Promise<void>((listo) => servidor.listen(0, '127.0.0.1', listo));
    base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    transporte.onModuleDestroy();
    await new Promise((listo) => servidor.close(listo));
  });

  const enviar = (equipo: string, origen = base) =>
    transporte.ios({
      ...{ url: `${origen}/3/device/${equipo}`, cabeceras: { 'apns-topic': 'app' }, cuerpo: Buffer.from('{"a":1}') },
    });

  it('iPhone: entrega por una sola conexión y devuelve lo que contesta el servicio', async () => {
    expect(await Promise.all([enviar('uno'), enviar('baja'), enviar('ocupado')])).toEqual([
      { estado: 200 },
      { estado: 410, motivo: 'Unregistered' },
      { estado: 429, esperar: 90 },
    ]);
    expect(conexiones).toBe(1);
    expect(recibido).toContainEqual({ ruta: '/3/device/uno', tema: 'app', cuerpo: '{"a":1}' });
  });

  it('da a cada dirección del servicio 8 segundos para conectar, en los dos canales', async () => {
    const conectar = jest.spyOn(Socket.prototype, 'connect');
    const otro = new Transporte();
    const peticion = { url: 'https://127.0.0.1:1/3/device/x', cabeceras: {}, cuerpo: Buffer.from('x') };
    for (const canal of ['web', 'ios'] as const) {
      conectar.mockClear();
      await otro[canal](peticion);
      const [opciones] = (conectar.mock.calls[0] as unknown[]).flat();
      expect(opciones).toMatchObject({ autoSelectFamilyAttemptTimeout: 8000 });
    }
    conectar.mockRestore();
    otro.onModuleDestroy();
  });

  it('sin respuesta del servicio da 0, no una excepción', async () => {
    const otro = new Transporte();
    const cerrado = { cabeceras: {}, cuerpo: Buffer.from('x') };
    expect(await otro.ios({ ...cerrado, url: 'http://127.0.0.1:1/3/device/x' })).toEqual({ estado: 0 });
    expect(await otro.web({ ...cerrado, url: 'https://127.0.0.1:1/x' })).toEqual({ estado: 0 });
    otro.onModuleDestroy();
    expect(await otro.web({ ...cerrado, url: 'https://127.0.0.1:1/x' })).toEqual({ estado: 0 });
  });
});
