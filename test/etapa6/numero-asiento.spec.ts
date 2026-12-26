import { Fila } from '../etapa1/entorno';
import { abrirCentro, Centro } from './centro';

jest.setTimeout(240000);
let c: Centro;
beforeAll(async () => {
  c = await abrirCentro('numero_asiento');
});
afterAll(() => c?.e.cerrar());

const numeroDe = async (id: unknown) =>
  (await c.e.sql('SELECT numero FROM contabilidad.asiento_numero WHERE id_transaccion = $1', [id]))[0].numero;

it('una compra, la lista de asientos y su detalle dicen el mismo número de asiento', async () => {
  const compra = await c.comprar({ id_bien: await c.producto() });
  // Tras un intento fallido la llave interna se adelanta al número: ahí es donde se confundían.
  await c.e.sql(`SELECT nextval('contabilidad.transaccion_id_transaccion_seq')`);
  const otra = await c.comprar({ id_bien: await c.producto() });
  const numero = await numeroDe(otra.id_transaccion);
  expect(numero).not.toBe(await numeroDe(compra.id_transaccion));

  const usuario = c.usuarios.CONTADOR;
  const { body: documentos } = await c.leer('documentos?tipo=COMPRA');
  const enCompras = documentos.data.find((fila: Fila) => fila.numero === otra.numero);
  expect(enCompras).toMatchObject({ numero_asiento: numero, numero_asiento_anulacion: null });

  const { body: lista } = await c.e.llamar('get', 'contabilidad/transaccion?limit=5', undefined, { usuario });
  const enLista = lista.data.find((fila: Fila) => String(fila.id_transaccion) === String(otra.id_transaccion));
  expect(enLista.numero_asiento).toBe(numero);
  const { body: detalle } = await c.e.llamar('get', `contabilidad/transaccion/${otra.id_transaccion}`, undefined, {
    usuario,
  });
  expect(detalle.data).toMatchObject({ numero_asiento: numero, numero_asiento_revertido: null });
});

it('la anulación nombra al asiento que deshace con ese mismo número', async () => {
  const compra = await c.comprar({ id_bien: await c.producto() });
  const numero = await numeroDe(compra.id_transaccion);
  await c.hecho(`documentos/COMPRA/${compra.id_compra}/anular`, { motivo: 'Se registró dos veces' });
  const [reverso] = await c.e.sql(
    'SELECT glosa, id_transaccion FROM contabilidad.transaccion WHERE id_transaccion_revertida = $1',
    [compra.id_transaccion],
  );
  expect(reverso.glosa).toBe(`Reversión del asiento ${numero} - Se registró dos veces`);
  const { body } = await c.leer('documentos?tipo=COMPRA');
  expect(body.data.find((fila: Fila) => fila.numero === compra.numero)).toMatchObject({
    numero_asiento_anulacion: await numeroDe(reverso.id_transaccion),
  });
});
