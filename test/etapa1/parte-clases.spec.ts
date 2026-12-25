import { crearEntorno, Entorno, Fila } from './entorno';
import { crearEscuela, crearEstudiante, crearLote, crearProducto, netosPorCuenta, stockDe, unico } from './datos';

jest.setTimeout(180000);

const PARTE = 'contabilidad/venta-clase/registrar-batch';
let e: Entorno;
let escuela: Awaited<ReturnType<typeof crearEscuela>>;

beforeAll(async () => {
  e = await crearEntorno('parte');
  escuela = await crearEscuela(e);
});
afterAll(async () => e?.cerrar());

const fila = (id_estudiante: number, extra: Fila = {}) => ({
  hora_ingreso: '19:00',
  hora_salida: '20:30',
  id_estudiante,
  id_tutor: escuela.id_tutor,
  id_aula: escuela.id_aula,
  id_materia_tree: escuela.id_materia_tree,
  motivo_clase: 'REFORZAMIENTO',
  efectivo: 100,
  precio_unitario: 100,
  ...extra,
});

describe('Parte de clases', () => {
  it('registra clase, venta y asiento con la hora escrita', async () => {
    const data = await e.ok('post', PARTE, { fecha: '2026-07-10', items: [fila(await crearEstudiante(e))] });
    const [registro] = data.registros;
    const [clase] = await e.sql(
      `SELECT hora_llegada::text AS llegada, hora_salida::text AS salida, motivo
         FROM servicios_educativos.clase_por_hora
        WHERE id_clase = (SELECT id_clase_por_hora FROM contabilidad.transaccion WHERE id_transaccion = $1)`,
      [registro.transaccion.id_transaccion],
    );
    expect(clase).toEqual({ llegada: '2026-07-10 19:00:00', salida: '2026-07-10 20:30:00', motivo: 'REFORZAMIENTO' });
    expect(registro.totales).toEqual({ debe: 100, haber: 100 });
  });

  it('una fila con error indica cuál es y no guarda ninguna', async () => {
    const alumno = await crearEstudiante(e);
    const antes = await e.sql(`SELECT count(*)::int AS n FROM contabilidad.transaccion`);
    const respuesta = await e.llamar('post', PARTE, {
      fecha: '2026-07-10',
      items: [fila(alumno), fila(alumno, { id_tutor: 999999 })],
    });
    expect(respuesta.status).toBeGreaterThanOrEqual(400);
    expect(respuesta.status).toBeLessThan(500);
    expect(respuesta.body.error.index).toBe(1);
    expect(await e.sql(`SELECT count(*)::int AS n FROM contabilidad.transaccion`)).toEqual(antes);
  });

  it.each([
    ['motivo_clase', 'PASEO', 422],
    ['hora_salida', '25:00', 400],
    ['fecha', '2026-02-30', 400],
  ])('un %s inválido señala campo y fila', async (campo, valor, estado) => {
    const alumno = await crearEstudiante(e);
    const respuesta = await e.llamar('post', PARTE, {
      fecha: '2026-07-10',
      items: [fila(alumno), fila(alumno, { [campo]: valor })],
    });
    expect([respuesta.status, respuesta.body.error.field, respuesta.body.error.index]).toEqual([estado, campo, 1]);
  });

  it('el doble envío del parte no duplica las clases', async () => {
    const alumno = await crearEstudiante(e);
    const clave = unico('parte');
    const cuerpo = { fecha: '2026-07-11', items: [fila(alumno)] };
    const respuestas = await Promise.all([1, 2, 3].map(() => e.llamar('post', PARTE, cuerpo, { clave })));
    expect(respuestas.map((r) => r.status)).toEqual([201, 201, 201]);
    const [clases] = await e.sql(
      `SELECT count(*)::int AS n FROM servicios_educativos.clase_por_hora WHERE id_estudiante = $1`,
      [alumno],
    );
    expect(clases.n).toBe(1);
  });

  it('no consume un paquete que el alumno no tiene', async () => {
    const respuesta = await e.llamar('post', PARTE, {
      fecha: '2026-07-10',
      items: [fila(await crearEstudiante(e), { efectivo: 0, paquete: 100 })],
    });
    expect([409, 422]).toContain(respuesta.status);
    expect(respuesta.body.error.code).toBe('SALDO_PAQUETE_INSUFICIENTE');
  });

  it('una clase no se cobra dos veces al mismo alumno', async () => {
    const alumno = await crearEstudiante(e);
    const clase = await e.ok('post', 'servicios_educativos/clase-por-hora', {
      id_estudiante: alumno,
      id_tutor: escuela.id_tutor,
      id_aula: escuela.id_aula,
      id_materia_tree: escuela.id_materia_tree,
      hora_llegada: '2026-07-12T15:00',
      motivo: 'Examen',
    });
    expect(clase.hora_llegada).toMatch(/^2026-07-12[T ]15:00:00/);
    const cobro = { fecha: '2026-07-12', items: [fila(alumno, { id_clase_por_hora: clase.id_clase })] };
    const respuestas = await Promise.all([1, 2].map(() => e.llamar('post', PARTE, cobro)));
    expect(respuestas.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(respuestas.find((r) => r.status === 409)?.body.error.code).toBe('CLASE_YA_COBRADA');
  });
});

describe('Motivos de clase', () => {
  it.each(['NIVELACION', 'APOYO', 'REFORZAMIENTO', 'AVANCE', 'RECUPERACION', 'EXAMEN', 'PRACTICO', 'OTRO'])(
    'acepta %s en el parte',
    async (motivo_clase) => {
      await e.ok('post', PARTE, { fecha: '2026-07-10', items: [fila(await crearEstudiante(e), { motivo_clase })] });
    },
  );
});

describe('Anulación de ventas', () => {
  it('anular una venta de clase revierte el asiento y anula venta y clase', async () => {
    const data = await e.ok('post', PARTE, { fecha: '2026-07-10', items: [fila(await crearEstudiante(e))] });
    const id = data.registros[0].transaccion.id_transaccion;
    const anulada = await e.ok('post', `contabilidad/venta/${id}/anular`, { motivo: 'Alumno equivocado' });
    expect(anulada.clases_anuladas).toHaveLength(1);
    const [estado] = await e.sql(
      `SELECT v.estado_documento, c.estado_operativo
         FROM contabilidad.transaccion_venta v
         JOIN contabilidad.transaccion t USING (id_transaccion)
         JOIN servicios_educativos.clase_por_hora c ON c.id_clase = t.id_clase_por_hora
        WHERE v.id_transaccion = $1`,
      [id],
    );
    expect(estado).toEqual({ estado_documento: 'ANULADO', estado_operativo: 'ANULADA' });
  });

  it.each(['contabilidad/venta/:id/anular', 'contabilidad/transaccion/:id/revert'])(
    '%s devuelve el inventario al mismo costo, una sola vez',
    async (ruta) => {
      const bien = await crearProducto(e);
      await crearLote(e, bien, 5, 7.35);
      const venta = await e.ok('post', 'contabilidad/venta-producto/registrar', {
        fecha: '2026-07-10',
        monto_qr: 36,
        items: [{ id_bien: bien, cantidad: 3, precio_unitario: 12 }],
      });
      const id = venta.transaccion.id_transaccion;
      expect(await stockDe(e, bien)).toBe(2);
      const url = ruta.replace(':id', String(id));
      const respuestas = await Promise.all([1, 2, 3].map(() => e.llamar('post', url, { motivo: 'Devolución' })));
      expect(respuestas.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      expect(await stockDe(e, bien)).toBe(5);
      const [stock] = await e.sql(`SELECT valor_total FROM inventario.v_stock_bien WHERE id_bien = $1`, [bien]);
      expect(Number(stock.valor_total)).toBeCloseTo(36.75, 6);

      const reverso = respuestas.find((r) => r.status === 201)?.body.data.asiento_reverso.id_transaccion;
      const [a, b] = [await netosPorCuenta(e, id), await netosPorCuenta(e, reverso)];
      for (const codigo of Object.keys(a)) expect(a[codigo] + b[codigo]).toBeCloseTo(0, 6);
    },
  );

  it('completa una venta cuyo asiento se revirtió antes sin devolver el inventario', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 5, 5);
    const venta = await e.ok('post', 'contabilidad/venta-producto/registrar', {
      fecha: '2026-07-10',
      monto_efectivo: 24,
      items: [{ id_bien: bien, cantidad: 2, precio_unitario: 12 }],
    });
    const id = venta.transaccion.id_transaccion;
    // Así quedaban las reversiones antiguas: solo el asiento inverso.
    const reversion = await e.db.transaction(async (manager) => {
      const [{ id_transaccion }] = await manager.query(
        `INSERT INTO contabilidad.transaccion
           (tipo_transaccion, sub_tipo_transaccion, fecha_transaccion, id_transaccion_revertida, motivo_reversion,
            fecha_reversion)
         VALUES ('GENERAL', 'REVERSO', '2026-07-11', $1, 'Antigua', now()) RETURNING id_transaccion`,
        [id],
      );
      await manager.query(
        `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
         SELECT $1, id_cuenta, haber, debe FROM contabilidad.transaccion_movimiento_cuenta WHERE id_transaccion = $2`,
        [id_transaccion, id],
      );
      return id_transaccion;
    });

    const anulada = await e.ok('post', `contabilidad/venta/${id}/anular`, { motivo: 'Completar' });
    expect(anulada.asiento_reverso.id_transaccion).toBe(reversion);
    expect(anulada.venta.estado_documento).toBe('ANULADO');
    expect(await stockDe(e, bien)).toBe(5);
    expect((await e.llamar('post', `contabilidad/venta/${id}/anular`, { motivo: 'Otra vez' })).status).toBe(409);
  });

  it('los detalles de una venta contabilizada no se editan ni borran, tampoco por SQL', async () => {
    const [detalle] = await e.sql(`SELECT * FROM contabilidad.transaccion_detalle_venta LIMIT 1`);
    const clavePrimaria = Object.keys(detalle).find((columna) => /^id_.*detalle/.test(columna)) as string;
    const id = detalle[clavePrimaria];
    const respuesta = await e.llamar('put', `contabilidad/transaccion-detalle-venta/${id}`, { cantidad: 99 });
    expect(respuesta.status).toBe(409);
    for (const sentencia of [
      'UPDATE contabilidad.transaccion_detalle_venta SET cantidad = 99',
      'DELETE FROM contabilidad.transaccion_detalle_venta',
    ]) {
      await expect(e.sql(`${sentencia} WHERE ${clavePrimaria} = $1`, [id])).rejects.toThrow(/contabilizad/i);
    }
  });
});
