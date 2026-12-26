import { descuadres } from './cuadre';
import { crearEscuela, crearEstudiante, crearLote, crearProducto, stockDe, unico } from './datos';
import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(240000);

const VENTA = 'contabilidad/venta-producto/registrar';
const PARTE = 'contabilidad/venta-clase/registrar-batch';
let e: Entorno;
let escuela: Fila;

beforeAll(async () => {
  e = await crearEntorno('concurrencia');
  escuela = await crearEscuela(e);
});
afterAll(() => e?.cerrar());
afterEach(async () => expect(await descuadres(e)).toEqual({}));

const vender = (idBien: number, fecha = '2026-07-10', clave?: string) =>
  e.llamar(
    'post',
    VENTA,
    { fecha, monto_efectivo: 12, items: [{ id_bien: idBien, cantidad: 1, precio_unitario: 12 }] },
    { clave },
  );
const veces = <T>(cantidad: number, hacer: (i: number) => PromiseLike<T>) =>
  Promise.all(Array.from({ length: cantidad }, (_, i) => hacer(i)));
/** `{ '201': 3, '409 STOCK_INSUFICIENTE': 57 }` */
const resumen = (respuestas: Array<{ status: number; body: Fila }>) =>
  respuestas.reduce<Record<string, number>>((total, { status, body }) => {
    const clave = status < 300 ? '201' : `${status} ${body.error?.code}`;
    return { ...total, [clave]: (total[clave] ?? 0) + 1 };
  }, {});

it('60 ventas a la vez de la última unidad: una sola entra', async () => {
  const bien = await crearProducto(e);
  await crearLote(e, bien, 1, 5);
  expect(resumen(await veces(60, () => vender(bien)))).toEqual({ '201': 1, '409 STOCK_INSUFICIENTE': 59 });
});

it('60 envíos con la misma clave: una venta y 60 respuestas iguales', async () => {
  const bien = await crearProducto(e);
  await crearLote(e, bien, 100, 5);
  const clave = unico('masiva');
  const respuestas = await veces(60, () => vender(bien, undefined, clave));
  expect(resumen(respuestas)).toEqual({ '201': 60 });
  expect(new Set(respuestas.map((r) => JSON.stringify(r.body.data))).size).toBe(1);
  expect(await stockDe(e, bien)).toBe(99);
});

it('ventas mezcladas con anulaciones dobles del mismo producto', async () => {
  const bien = await crearProducto(e);
  await crearLote(e, bien, 40, 5.55);
  const ids = (await veces(15, () => vender(bien))).map((r) => r.body.data.transaccion.id_transaccion);
  const anulaciones = veces(30, (i) => e.llamar('post', `contabilidad/venta/${ids[i % 15]}/anular`, { motivo: 'x' }));
  const ventas = veces(20, () => vender(bien));
  expect(resumen(await anulaciones)).toEqual({ '201': 15, '409 DOCUMENTO_CONTABILIZADO': 15 });
  expect(resumen(await ventas)).toEqual({ '201': 20 });
  expect(await stockDe(e, bien)).toBe(20);
});

it('cerrar el mes mientras se vende y se anula: nada queda a medias', async () => {
  const bien = await crearProducto(e);
  await crearLote(e, bien, 400, 5);
  const periodo = await e.ok('post', 'contabilidad/reportes/periodos', { anio: 2026, mes: 8 });
  const contar = async () =>
    (
      await e.sql(`SELECT count(*)::int AS n FROM contabilidad.transaccion
                    WHERE fecha_transaccion BETWEEN '2026-08-01' AND '2026-08-31'`)
    )[0].n;
  const previas = await veces(10, () => vender(bien, '2026-08-05'));
  const mezcla = await Promise.all([
    ...Array.from({ length: 20 }, () => vender(bien, '2026-08-05')),
    e.llamar('post', `contabilidad/reportes/periodos/${periodo.id_periodo}/cerrar`, {}),
    ...previas.map((r) =>
      e.llamar('post', `contabilidad/venta/${r.body.data.transaccion.id_transaccion}/anular`, {
        motivo: 'x',
        fecha_transaccion: '2026-08-06',
      }),
    ),
    ...Array.from({ length: 20 }, () => vender(bien, '2026-08-05')),
  ]);
  expect(mezcla[20].status).toBe(201);
  const { '201': aceptadas, ...rechazos } = resumen(mezcla);
  expect(Object.keys(rechazos).filter((clave) => clave !== '409 PERIODO_CERRADO')).toEqual([]);
  // Aceptadas menos el propio cierre, más las 10 previas: ni un asiento de más ni de menos.
  expect(await contar()).toBe(aceptadas - 1 + 10);
  expect((await vender(bien, '2026-08-31')).status).toBe(409);
});

describe('Partes con las mismas filas en distinto orden', () => {
  const enviar = (filas: Fila[], fecha = (_i: number) => '2026-07-12') =>
    veces(24, (i) => e.llamar('post', PARTE, { fecha: fecha(i), items: i % 2 ? filas : [...filas].reverse() }));

  it('sobre clases existentes: un solo parte las cobra y nadie espera en círculo', async () => {
    const clases = [];
    for (let i = 0; i < 6; i += 1) {
      const [clase] = await e.sql(
        `INSERT INTO servicios_educativos.clase_por_hora
           (id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, hora_salida, motivo, estado_operativo)
         VALUES ($1, $2, $3, $4, '2026-07-12T10:00', '2026-07-12T11:00', 'APOYO', 'CERRADA') RETURNING id_clase`,
        [escuela.id_aula, await crearEstudiante(e), escuela.id_tutor, escuela.id_materia_tree],
      );
      clases.push({ id_clase_por_hora: clase.id_clase, efectivo: 10 });
    }
    expect(resumen(await enviar(clases))).toEqual({ '201': 1, '409 CLASE_YA_COBRADA': 23 });
  });

  it('alumnos sin cuenta todavía: se crea una por alumno y entran todos', async () => {
    const filas: Fila[] = [];
    for (let i = 0; i < 4; i += 1) {
      const id_estudiante = await crearEstudiante(e);
      filas.push({
        ...escuela,
        id_estudiante,
        hora_ingreso: '08:00',
        hora_salida: '09:00',
        motivo_clase: 'APOYO',
        cxc: 10,
      });
    }
    // Cada parte es de otro día: el mismo día y hora sería la misma clase.
    const otroDia = (i: number) => `2026-07-${String(i + 1).padStart(2, '0')}`;
    expect(resumen(await enviar(filas, otroDia))).toEqual({ '201': 24 });
  });
});
