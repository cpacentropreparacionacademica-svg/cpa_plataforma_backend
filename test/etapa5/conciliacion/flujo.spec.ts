import { cuentaPorCodigo, unico } from '../../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../../etapa1/entorno';
import { asentar, crearPersonas, fijarHoy, Personas } from '../comun';
import * as c from './comun';

jest.setTimeout(300000);

let e: Entorno;
let p: Personas;
const { CONC, BANCO, QR, csv } = c;
const GASTO = '5.6.002';
const por = (usuario: number) => ({ usuario, clave: unico('envio') });

beforeAll(async () => {
  fijarHoy('2026-08-10T10:00:00-04:00');
  e = await crearEntorno('conciliacion');
  p = await crearPersonas(e);
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});
/** Cada caso usa sus propias cuentas contables: una cuenta es de un solo banco. */
afterEach(() =>
  e.db.transaction(async (manager) => {
    await manager.query(`SET LOCAL session_replication_role = replica`);
    const tablas = [
      'conciliacion_cierre',
      'conciliacion_item',
      'conciliacion_grupo',
      'conciliacion_regla',
      'conciliacion_aviso_visto',
    ];
    tablas.push(
      'movimiento_banco',
      'extracto_bancario',
      'conciliacion_partida_inicial',
      'cuenta_bancaria_libro',
      'cuenta_bancaria',
    );
    tablas.push('transaccion_movimiento_cuenta', 'transaccion');
    for (const tabla of tablas) await manager.query(`DELETE FROM contabilidad.${tabla}`);
  }),
);

const cuentaNueva = (extra: Fila = {}) => c.crearCuentaBancaria(e, p.contador, [BANCO, QR], extra);
const emparejar = (cuenta: string, grupos: Fila[]) =>
  e.llamar('post', `${CONC}/cuentas/${cuenta}/emparejamientos`, { grupos }, por(p.contador));
const resumen = (cuenta: string, mes = '2026-06'): Promise<Fila> =>
  e.ok('get', `${CONC}/cuentas/${cuenta}/resumen?mes=${mes}`);
const cerrar = (cuenta: string, cuerpo: Fila) =>
  e.llamar('post', `${CONC}/cuentas/${cuenta}/cerrar`, { mes: '2026-06', ...cuerpo }, por(p.contador));
const propuestas = (cuenta: string, vista: string): Promise<Fila> =>
  e.ok('get', `${CONC}/cuentas/${cuenta}/propuestas?vista=${vista}`);

/** Pago a un tutor con su referencia: el emparejamiento que hoy puede ser seguro. */
async function pagarTutor(fecha: string, importe: number, referencia: string): Promise<number> {
  const persona = await c.crearAlumno(e, 'Tutor', unico('Apellido'));
  const [{ id }] = await e.sql(
    `WITH t AS (INSERT INTO persona.persona_tutor (id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
       VALUES ($1, 45, 'SENIOR', 'UNIVERSITARIO') RETURNING id_tutor)
     INSERT INTO contabilidad.pago_tutor (id_tutor, periodo_inicio, referencia_pago) SELECT id_tutor, $2, $3 FROM t RETURNING id_pago_tutor AS id`,
    [persona, fecha, referencia],
  );
  return c.asentarDe(
    e,
    fecha,
    [
      [BANCO, -importe],
      ['4.1.01.001', importe],
    ],
    { id_pago_tutor: id },
  );
}

describe('Extractos', () => {
  it('guarda lo leído, y subirlo otra vez o con fechas que se solapan no duplica', async () => {
    const cuenta = await cuentaNueva();
    const filas: c.FilaBanco[] = [
      ['2026-06-01', '9001', 'QR ANA', 40],
      ['2026-06-01', '9001', 'QR ANA', 40],
      ['2026-06-02', '9002', 'QR LUIS', 80],
    ];
    const primero = await c.subir(e, cuenta, csv(filas, 100), p.contador);
    expect(primero).toMatchObject({ numero: expect.stringMatching(/^EX-2026-/), nuevas: 3, repetidas: 0 });
    expect((await c.movimientosDelBanco(e, cuenta)).map(({ ocurrencia }) => ocurrencia)).toEqual([1, 2, 1]);

    expect(await c.previa(e, cuenta, csv(filas, 100), p.contador)).toMatchObject({
      ya_subido: primero.numero,
      origen_formato: 'GUARDADO',
    });
    expect(await c.subir(e, cuenta, csv(filas, 100), p.contador)).toMatchObject({ nuevas: 0, repetidas: 3 });
    const solapado: c.FilaBanco[] = [filas[2], ['2026-06-03', '9003', 'QR SOFIA', 60]];
    expect(await c.subir(e, cuenta, csv(solapado, 180), p.contador)).toMatchObject({ nuevas: 1, repetidas: 1 });
    expect(await c.movimientosDelBanco(e, cuenta)).toHaveLength(4);
    const { 0: detalle } = await e.ok('get', `${CONC}/cuentas`);
    expect(detalle).toMatchObject({
      desde: '2026-06-01',
      saldo_inicial: '100.00',
      extracto_hasta: '2026-06-03',
      banco_pendiente: 4,
    });
  });

  it('un extracto más antiguo corre la partida hacia atrás sin cambiar el saldo', async () => {
    const cuenta = await cuentaNueva();
    await c.subir(e, cuenta, csv([['2026-07-01', '1', 'B', 40]], 180), p.contador);
    await c.subir(e, cuenta, csv([['2026-06-01', '2', 'A', 80]], 100), p.contador);
    const { 0: detalle } = await e.ok('get', `${CONC}/cuentas`);
    expect(detalle).toMatchObject({ desde: '2026-06-01', saldo_inicial: '100.00' });
  });

  it('lo dudoso, los errores y los saltos de saldo esperan una decisión', async () => {
    const cuenta = await cuentaNueva();
    await c.subir(e, cuenta, csv([['2026-06-01', '1', 'QR ANA', 40]], null), p.contador, { saldo_inicial: '0' });
    const texto =
      'Fecha;Referencia;Detalle;Importe\n01/06/2026;1;QR ANA ROJAS;40.00\n02/06/2026;2;Raro;cuarenta\n03/06/2026;3;Bien;60.00';
    const archivo = Buffer.from(texto);
    const vista = await c.previa(e, cuenta, archivo, p.contador);
    expect(vista.resumen).toMatchObject({ nuevas: 1, dudosas: 1, con_error: 1 });
    const enviar = (datos: Fila) =>
      c.enviar(e, `cuentas/${cuenta}/extractos`, archivo, { huella: vista.huella, ...datos }, por(p.contador));
    const sinDecidir = await enviar({});
    expect([sinDecidir.status, sinDecidir.body.error.code]).toEqual([422, 'FILAS_SIN_DECIDIR']);
    expect((await enviar({ decisiones: { 2: 'GUARDAR', 3: 'GUARDAR' } })).body.error.code).toBe('FILAS_SIN_DECIDIR');
    expect((await enviar({ decisiones: { 2: 'GUARDAR', 3: 'OMITIR' } })).body.data).toMatchObject({ nuevas: 2 });

    const conSalto = csv([
      ['2026-06-04', '4', 'A', 10, 10],
      ['2026-06-05', '5', 'B', 10, 90],
    ]);
    const { huella } = await c.previa(e, cuenta, conSalto, p.contador);
    const salto = await c.enviar(e, `cuentas/${cuenta}/extractos`, conSalto, { huella }, por(p.contador));
    expect(salto.body.error.code).toBe('SALDO_CON_SALTOS');
  });

  it('no guarda si la vista previa cambió, y repetir el envío da la misma respuesta', async () => {
    const cuenta = await cuentaNueva();
    const archivo = csv([['2026-06-01', '1', 'QR', 40]]);
    const { huella } = await c.previa(e, cuenta, archivo, p.contador);
    const clave = unico('mismo');
    const ruta = `cuentas/${cuenta}/extractos`;
    const envios = await Promise.all(
      [1, 2, 3].map(() => c.enviar(e, ruta, archivo, { huella }, { usuario: p.contador, clave })),
    );
    expect(new Set(envios.map(({ body }) => body.data?.numero)).size).toBe(1);
    expect(envios.map(({ status }) => status)).toEqual([201, 201, 201]);
    const tarde = await c.enviar(e, ruta, archivo, { huella }, por(p.contador));
    expect([tarde.status, tarde.body.error.code]).toEqual([409, 'VISTA_PREVIA_DESACTUALIZADA']);
    expect((await c.enviar(e, ruta, archivo, { huella }, { usuario: p.contador })).body.error.field).toBe(
      'Idempotency-Key',
    );
  });

  it('dos personas suben a la vez el mismo extracto: se guarda una sola vez', async () => {
    const cuenta = await cuentaNueva();
    const archivo = csv([['2026-06-01', '1', 'QR', 40]]);
    const { huella } = await c.previa(e, cuenta, archivo, p.contador);
    const envios = await Promise.all(
      [p.contador, p.direccion].map((usuario) =>
        c.enviar(e, `cuentas/${cuenta}/extractos`, archivo, { huella }, por(usuario)),
      ),
    );
    expect(envios.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await c.movimientosDelBanco(e, cuenta)).toHaveLength(1);
  });

  it('se anula si nada está conciliado ni lo pisa otro posterior', async () => {
    const cuenta = await cuentaNueva();
    const uno = await c.subir(e, cuenta, csv([['2026-06-01', '1', 'A', 40]]), p.contador);
    const dos = await c.subir(
      e,
      cuenta,
      csv([
        ['2026-06-01', '1', 'A', 40],
        ['2026-06-02', '2', 'B', 40],
      ]),
      p.contador,
    );
    const anular = (id: string) =>
      e.llamar('post', `${CONC}/extractos/${id}/anular`, { motivo: 'Era de otra cuenta' }, por(p.contador));
    expect((await anular(uno.id_extracto)).body.error.code).toBe('EXTRACTO_EN_USO');
    expect((await anular(dos.id_extracto)).status).toBe(201);
    expect((await anular(uno.id_extracto)).status).toBe(201);
    expect((await e.ok('get', `${CONC}/cuentas`))[0]).toMatchObject({ desde: null, saldo_inicial: null });
    expect((await c.subir(e, cuenta, csv([['2026-06-01', '1', 'A', 40]]), p.contador)).nuevas).toBe(1);
  });

  it('un PDF o un archivo dañado se rechaza con un mensaje claro', async () => {
    const cuenta = await cuentaNueva();
    const r = await c.enviar(
      e,
      `cuentas/${cuenta}/extractos/previa`,
      Buffer.from('%PDF-1.4'),
      {},
      { usuario: p.contador },
    );
    expect([r.status, r.body.error.code]).toEqual([400, 'ARCHIVO_NO_VALIDO']);
    const sin = await e.llamar('post', `${CONC}/cuentas/${cuenta}/extractos/previa`, {}, { usuario: p.contador });
    expect([sin.status, sin.body.error.field]).toEqual([400, 'archivo']);
  });
});

describe('Emparejar', () => {
  it('confirma los seguros de un toque, deshace con motivo y deja rastro', async () => {
    const cuenta = await cuentaNueva();
    await pagarTutor('2026-06-01', 250, '7700112');
    await c.cobrar(e, '2026-06-01', 40);
    await c.subir(
      e,
      cuenta,
      csv(
        [
          ['2026-06-01', '7700112', 'TRANSFERENCIA', -250],
          ['2026-06-02', '1', 'QR', 40],
        ],
        1000,
      ),
      p.contador,
    );
    const { huella, conteos, filas } = await propuestas(cuenta, 'SEGURO');
    expect(conteos).toMatchObject({ seguras: 1, probables: 1 });
    expect(filas[0].razones).toContain('La referencia es la misma');
    const confirmar = (h: string, clave = unico('c')) =>
      e.llamar('post', `${CONC}/cuentas/${cuenta}/confirmar-seguros`, { huella: h }, { usuario: p.contador, clave });
    expect((await confirmar('otra')).body.error.code).toBe('PROPUESTAS_DESACTUALIZADAS');
    const clave = unico('doble');
    const [uno, dos] = await Promise.all([confirmar(huella, clave), confirmar(huella, clave)]);
    expect([uno.body.data, dos.body.data]).toEqual([{ conciliados: 1 }, { conciliados: 1 }]);

    const lista = await e.ok('get', `${CONC}/cuentas/${cuenta}/emparejamientos`);
    expect(lista.filas).toMatchObject([{ origen: 'SEGURO', puntaje: 100, se_puede_deshacer: true }]);
    const deshacer = (motivo?: string) =>
      e.llamar('post', `${CONC}/emparejamientos/${lista.filas[0].id_grupo}/deshacer`, { motivo }, por(p.contador));
    expect((await deshacer()).status).toBe(400);
    expect((await deshacer('Era otro pago')).status).toBe(201);
    expect((await deshacer('Era otro pago')).body.error.code).toBe('YA_DESHECHO');
    const rastro = await e.ok('get', `${CONC}/cuentas/${cuenta}/emparejamientos?estado=DESHECHO`);
    expect(rastro.filas).toMatchObject([{ motivo: 'Era otro pago', deshecho_por: 'Contador Prueba' }]);
    expect((await propuestas(cuenta, 'SEGURO')).conteos.seguras).toBe(1);
  });

  it('solo une lo que suma igual, y cada movimiento una sola vez aunque lo pidan a la vez', async () => {
    const cuenta = await cuentaNueva();
    const [a, b] = [await c.cobrar(e, '2026-06-01', 40), await c.cobrar(e, '2026-06-01', 60)];
    const libro = [await c.movimientoDe(e, a), await c.movimientoDe(e, b)];
    await c.subir(e, cuenta, csv([['2026-06-02', '1', 'QR', 100]]), p.contador, { desde: '2026-06-01' });
    const [{ id }] = await c.movimientosDelBanco(e, cuenta);
    const mal = await emparejar(cuenta, [{ banco: [id], libro: [libro[0]] }]);
    expect([mal.status, mal.body.error.code]).toEqual([422, 'NO_SUMAN_LO_MISMO']);
    const envios = await Promise.all([1, 2, 3].map(() => emparejar(cuenta, [{ banco: [id], libro }])));
    expect(envios.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    const grupo = envios.find(({ status }) => status === 201)?.body.data.ids[0];
    await expect(
      e.sql(`UPDATE contabilidad.conciliacion_grupo SET hasta = '2026-06-09' WHERE id_grupo = $1`, [grupo]),
    ).rejects.toThrow();
    await expect(e.sql(`DELETE FROM contabilidad.conciliacion_item WHERE id_grupo = $1`, [grupo])).rejects.toThrow();
    await expect(
      e.sql(`INSERT INTO contabilidad.conciliacion_item (id_grupo, id_movimiento) VALUES ($1, $2)`, [
        grupo,
        await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 5)),
      ]),
    ).rejects.toThrow();
  });

  it('no acepta movimientos de otra cuenta ni anteriores al primer extracto', async () => {
    const cuenta = await c.crearCuentaBancaria(e, p.contador, [QR]);
    const antes = await c.movimientoDe(e, await c.cobrar(e, '2026-05-20', 40));
    const ajeno = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40, undefined, BANCO), BANCO);
    await c.subir(e, cuenta, csv([['2026-06-01', '1', 'QR', 40]]), p.contador);
    const [{ id }] = await c.movimientosDelBanco(e, cuenta);
    for (const libro of [antes, ajeno]) {
      const r = await emparejar(cuenta, [{ banco: [id], libro: [libro] }]);
      expect([r.status, r.body.error.code]).toEqual([422, 'MOVIMIENTO_AJENO']);
    }
  });

  it('aprende quién paga por qué alumno, lo olvida al deshacer y deja editar la regla', async () => {
    const cuenta = await cuentaNueva();
    const alumno = await c.crearAlumno(e, 'Rosa', 'Quiroga Lima');
    const primero = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40, alumno));
    await c.subir(e, cuenta, csv([['2026-06-01', '1', 'QR DE HUGO TERRAZAS BLANCO', 40]]), p.contador);
    const [{ id }] = await c.movimientosDelBanco(e, cuenta);
    const { ids } = (await emparejar(cuenta, [{ banco: [id], libro: [primero] }])).body.data;
    const reglas = () => e.ok('get', `${CONC}/reglas`);
    expect(await reglas()).toMatchObject([
      { tipo: 'PAGADOR', patron: 'hugo terrazas blanco', persona: 'Rosa Quiroga Lima', veces: 1 },
    ]);

    for (const quien of [alumno, await c.crearAlumno(e, 'Otra', 'Persona Distinta')])
      await c.cobrar(e, '2026-06-09', 40, quien);
    await c.subir(e, cuenta, csv([['2026-06-09', '2', 'Terrazas Blanco Hugo', 40]], 40), p.contador);
    const [propuesta] = (await propuestas(cuenta, 'PROBABLE')).filas;
    expect(propuesta).toMatchObject({ empate: false, libro: [{ personas: ['Rosa Quiroga Lima'] }] });
    expect(propuesta.razones).toContain('Ese nombre ya pagó por este alumno una vez');

    await e.ok('post', `${CONC}/emparejamientos/${ids[0]}/deshacer`, { motivo: 'Me equivoqué' }, por(p.contador));
    expect(await reglas()).toEqual([]);
    await emparejar(cuenta, [{ banco: [id], libro: [primero] }]);
    const { 0: regla } = await reglas();
    const editada = await e.ok('put', `${CONC}/reglas/${regla.id_regla}`, {
      patron: 'Hugo TERRAZAS',
      id_persona: alumno,
    });
    expect(editada).toMatchObject({ patron: 'hugo terrazas', origen: 'EDITADA' });
    expect((await e.llamar('post', `${CONC}/reglas/${regla.id_regla}/eliminar`, {})).status).toBe(200);
    expect(await reglas()).toEqual([]);
  });
});

describe('Registrar lo que solo está en el banco', () => {
  it('asienta la comisión, la concilia y la próxima vez propone la misma cuenta', async () => {
    const cuenta = await cuentaNueva();
    await c.subir(e, cuenta, csv([['2026-06-30', '55', 'COMISION MANTENIMIENTO JUNIO', -15]], 100), p.contador);
    const [pendiente] = (await propuestas(cuenta, 'SIN_PAREJA_BANCO')).filas;
    expect(pendiente.asiento_sugerido).toMatchObject({ clase: 'COMISION', id_cuenta: null });
    const id_cuenta = String(await cuentaPorCodigo(e, GASTO));
    const asientos = [{ banco: [pendiente.id], clase: 'COMISION', id_cuenta }];
    const registrar = (cuerpo: Fila, clave = unico('a')) =>
      e.llamar('post', `${CONC}/cuentas/${cuenta}/asientos`, cuerpo, { usuario: p.contador, clave });
    const clave = unico('asiento');
    const [uno, dos] = await Promise.all([registrar({ asientos }, clave), registrar({ asientos }, clave)]);
    expect(uno.status).toBe(201);
    expect(dos.body.data).toEqual(uno.body.data);
    const lineas = await e.sql(
      `SELECT c.codigo, m.debe::float8, m.haber::float8, t.fecha_transaccion::text AS fecha, t.glosa FROM contabilidad.transaccion t
         JOIN contabilidad.transaccion_movimiento_cuenta m USING (id_transaccion) JOIN contabilidad.cuenta c USING (id_cuenta) ORDER BY m.id_movimiento`,
    );
    const comun = { fecha: '2026-06-30', glosa: 'Comisión del banco, referencia 55' };
    expect(lineas).toEqual([
      { codigo: GASTO, debe: 15, haber: 0, ...comun },
      { codigo: BANCO, debe: 0, haber: 15, ...comun },
    ]);
    expect((await registrar({ asientos })).body.error.code).toBe('YA_CONCILIADO');

    await c.subir(e, cuenta, csv([['2026-07-31', '56', 'COMISION MANTENIMIENTO JULIO', -15]], 85), p.contador);
    const [otra] = (await propuestas(cuenta, 'SIN_PAREJA_BANCO')).filas;
    expect(otra.asiento_sugerido).toMatchObject({
      clase: 'COMISION',
      id_cuenta,
      razon: expect.stringContaining('Antes'),
    });
  });

  it('registra solo la diferencia cuando el cobro llegó con descuento, y nada a medias', async () => {
    const cuenta = await cuentaNueva();
    const libro = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40));
    await c.subir(
      e,
      cuenta,
      csv([
        ['2026-06-02', '1', 'QR', 39.5],
        ['2026-06-03', '2', 'X', 5],
      ]),
      p.contador,
      { desde: '2026-06-01' },
    );
    const [qr, otro] = await c.movimientosDelBanco(e, cuenta);
    const id_cuenta = String(await cuentaPorCodigo(e, GASTO));
    const registrar = (asientos: Fila[]) =>
      e.llamar('post', `${CONC}/cuentas/${cuenta}/asientos`, { asientos }, por(p.contador));
    const propia = String(await cuentaPorCodigo(e, QR));
    const mal = await registrar([
      { banco: [qr.id], libro: [libro], clase: 'COMISION', id_cuenta },
      { banco: [otro.id], id_cuenta: propia },
    ]);
    expect([mal.status, mal.body.error]).toMatchObject([422, { code: 'CUENTA_DEL_BANCO', index: 1 }]);
    expect((await e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`))[0].n).toBe(1);
    expect((await registrar([{ banco: [qr.id], libro: [libro], clase: 'COMISION', id_cuenta }])).status).toBe(201);
    expect(await resumen(cuenta)).toMatchObject({
      saldo_libro: '39.50',
      sin_registrar: '5.00',
      en_transito: '0.00',
      saldo_banco: '44.50',
    });
  });
});

describe('Cerrar el mes', () => {
  const JUNIO: c.FilaBanco[] = [
    ['2026-06-01', '1', 'QR UNO', 40],
    ['2026-06-10', '2', 'DEPOSITO', 500],
  ];
  async function preparar() {
    const cuenta = await cuentaNueva();
    await asentar(e, '2026-05-15', [
      [BANCO, 1000],
      ['4.1.01.001', -1000],
    ]);
    const cobrado = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40));
    await c.cobrar(e, '2026-06-30', 60);
    await c.subir(e, cuenta, csv(JUNIO, 1000), p.contador, { desde: '2026-06-01', hasta: '2026-06-30' });
    const [uno] = await c.movimientosDelBanco(e, cuenta);
    await emparejar(cuenta, [{ banco: [uno.id], libro: [cobrado] }]);
    return cuenta;
  }

  it('el resumen cuadra: banco + en tránsito − sin registrar = libro', async () => {
    const cuenta = await preparar();
    const r = await resumen(cuenta);
    expect(r).toMatchObject({
      saldo_banco: '1540.00',
      saldo_segun_extracto: '1540.00',
      en_transito: '60.00',
      sin_registrar: '500.00',
      saldo_libro: '1100.00',
      diferencia_inicial: '0.00',
      pide_motivo: true,
      se_puede_cerrar: true,
      impedimentos: [],
    });
    expect(r.partidas_en_transito).toMatchObject({ cantidad: 1, filas: [{ importe: '60.00' }] });
  });

  it('cierra, protege el mes, y lo reabre otra persona con motivo', async () => {
    const cuenta = await preparar();
    const { huella } = await resumen(cuenta);
    expect((await cerrar(cuenta, { huella })).body.error.code).toBe('FALTA_MOTIVO');
    const motivo_pendientes = 'Depósito que nadie reconoce';
    const cierres = await Promise.all([1, 2].map(() => cerrar(cuenta, { huella, motivo_pendientes })));
    expect(cierres.map(({ status }) => status).sort()).toEqual([201, 409]);
    const cierre = cierres.find(({ status }) => status === 201)?.body.data;
    expect(cierre).toMatchObject({ numero: expect.stringMatching(/^CB-2026-/), mes: '2026-06', estado: 'CERRADA' });

    const [grupo] = (await e.ok('get', `${CONC}/cuentas/${cuenta}/emparejamientos`)).filas;
    expect(grupo.se_puede_deshacer).toBe(false);
    const deshacer = await e.llamar(
      'post',
      `${CONC}/emparejamientos/${grupo.id_grupo}/deshacer`,
      { motivo: 'Cambio' },
      por(p.contador),
    );
    expect([deshacer.status, deshacer.body.error.code]).toEqual([409, 'CONCILIACION_CERRADA']);
    const tarde = csv([['2026-06-20', '9', 'TARDE', 5]], null);
    const vista = await c.previa(e, cuenta, tarde, p.contador);
    const subida = await c.enviar(e, `cuentas/${cuenta}/extractos`, tarde, { huella: vista.huella }, por(p.contador));
    expect(subida.body.error.code).toBe('CONCILIACION_CERRADA');

    // Lo que quedó en tránsito se concilia en julio sin tocar junio.
    await c.subir(e, cuenta, csv([['2026-07-01', '3', 'QR', 60]], 1540), p.contador);
    const transito = (await propuestas(cuenta, 'PROBABLE')).filas;
    expect(
      (await emparejar(cuenta, [{ banco: [transito[0].banco[0].id], libro: [transito[0].libro[0].id] }])).status,
    ).toBe(201);
    const meses = await e.ok('get', `${CONC}/cuentas/${cuenta}/meses`);
    expect(meses.find((m: Fila) => m.mes === '2026-06')).toMatchObject({
      estado: 'CERRADA',
      libro_cambio: false,
      en_transito: '60.00',
    });
    await c.cobrar(e, '2026-06-15', 7);
    const despues = await e.ok('get', `${CONC}/cuentas/${cuenta}/meses`);
    expect(despues.find((m: Fila) => m.mes === '2026-06').libro_cambio).toBe(true);

    const reabrir = (usuario: number, motivo?: string) =>
      e.llamar('post', `${CONC}/cierres/${cierre.id_cierre}/reabrir`, { motivo }, por(usuario));
    expect((await reabrir(p.contador, 'Falta uno')).body.error.code).toBe('SEPARACION_DE_FUNCIONES');
    expect((await reabrir(p.direccion)).status).toBe(400);
    expect((await reabrir(p.direccion, 'Faltaba un cobro')).status).toBe(201);
    expect((await reabrir(p.direccion, 'Faltaba un cobro')).body.error.code).toBe('YA_REABIERTA');
    const [junio] = (await e.ok('get', `${CONC}/cuentas/${cuenta}/meses`)).filter((m: Fila) => m.mes === '2026-06');
    expect(junio).toMatchObject({ estado: 'PENDIENTE', reaperturas: [{ motivo: 'Faltaba un cobro' }] });
  });

  it('no cierra con huecos, saldos que no coinciden, diferencias de partida ni fuera de orden', async () => {
    const cuenta = await cuentaNueva();
    const codigos = async (mes?: string) => (await resumen(cuenta, mes)).impedimentos.map(({ codigo }: Fila) => codigo);
    expect(await codigos()).toEqual(['SIN_EXTRACTO']);
    const antes = await asentar(e, '2026-05-15', [
      [BANCO, 1000],
      ['4.1.01.001', -1000],
    ]);
    await c.subir(e, cuenta, csv(JUNIO, 900), p.contador);
    expect(await codigos()).toEqual(['FALTA_EXTRACTO', 'DIFERENCIA_INICIAL']);
    expect(await codigos('2026-08')).toContain('MES_SIN_TERMINAR');

    // El banco empezó con 900 porque 100 del libro todavía no habían llegado.
    const transito = await c.movimientoDe(e, await c.cobrar(e, '2026-05-31', 100));
    await e.sql(`UPDATE contabilidad.cuenta_bancaria SET saldo_inicial = 1000`);
    const partidas = [{ id_movimiento: transito, trato: 'EN_TRANSITO' }];
    const iniciales = await e.ok('put', `${CONC}/cuentas/${cuenta}/partidas-iniciales`, { partidas });
    expect(iniciales.diferencia).toBe('0.00');
    const mal = [{ id_movimiento: await c.movimientoDe(e, antes, BANCO), trato: 'AJUSTE_INICIAL' }];
    expect((await e.llamar('put', `${CONC}/cuentas/${cuenta}/partidas-iniciales`, { partidas: mal })).status).toBe(400);
    expect(await resumen(cuenta)).toMatchObject({ en_transito: '100.00' });
    // Ahora el saldo que trae el extracto (900 + 540) no es el de los movimientos.
    expect(await codigos()).toEqual(['FALTA_EXTRACTO', 'SALDO_NO_COINCIDE']);
    await expect(
      e.sql(
        `INSERT INTO contabilidad.conciliacion_cierre (numero, id_cuenta_bancaria, mes, saldo_banco, en_transito, sin_registrar, saldo_libro, cerrado_por)
         VALUES ('CB-2026-9999', $1, '2026-07-01', 0, 0, 0, 0, $2)`,
        [cuenta, p.contador],
      ),
    ).rejects.toThrow('en orden');
  });

  it('sin saldo en el extracto, lo escribe quien cierra y tiene que coincidir', async () => {
    const cuenta = await cuentaNueva();
    await c.cobrar(e, '2026-06-01', 40);
    const datos = { saldo_inicial: '0', desde: '2026-06-01', hasta: '2026-06-30' };
    await c.subir(e, cuenta, csv([['2026-06-01', '1', 'QR', 40]], null), p.contador, datos);
    const { huella, pide_saldo } = await resumen(cuenta);
    expect(pide_saldo).toBe(true);
    const motivo_pendientes = 'En revisión';
    expect((await cerrar(cuenta, { huella, motivo_pendientes })).body.error.code).toBe('FALTA_SALDO');
    expect((await cerrar(cuenta, { huella, motivo_pendientes, saldo_banco: 45 })).body.error.code).toBe(
      'SALDO_NO_COINCIDE',
    );
    expect((await cerrar(cuenta, { huella, motivo_pendientes, saldo_banco: 40 })).status).toBe(201);
  });
});

describe('Cuentas y avisos', () => {
  it('una cuenta contable es de un solo banco, y el efectivo de ninguno', async () => {
    const crear = async (codigos: string[], extra: Fila = {}) => {
      const cuentas = [];
      for (const codigo of codigos) cuentas.push(String(await cuentaPorCodigo(e, codigo)));
      return e.llamar(
        'post',
        `${CONC}/cuentas`,
        { nombre: c.nombreDeBanco(), cuentas, ...extra },
        { usuario: p.contador },
      );
    };
    expect((await crear([QR])).status).toBe(201);
    expect((await crear([QR])).body.error.code).toBe('CUENTA_DE_OTRO_BANCO');
    expect((await crear([c.CAJA])).body.message).toContain('cierre de caja');
    expect((await crear(['4.1.01.001'])).body.error.code).toBe('REGLA_NO_CUMPLIDA');
    expect((await crear([BANCO], { nombre: 'Cuenta 1234567890' })).body.error.field).toBe('nombre');
  });

  it('avisa del QR que no llegó y recuerda quién lo revisó', async () => {
    const cuenta = await cuentaNueva();
    await c.cobrar(e, '2026-06-01', 40);
    await c.subir(e, cuenta, csv([['2026-06-20', '1', 'OTRO', 500]]), p.contador, { desde: '2026-06-01' });
    const { 0: aviso } = await e.ok('get', `${CONC}/cuentas/${cuenta}/avisos`);
    expect(aviso).toMatchObject({ tipo: 'QR_SIN_LLEGAR', visto: null, libro: [{ importe: '40.00' }] });
    await e.ok(
      'post',
      `${CONC}/cuentas/${cuenta}/avisos/visto`,
      { clave: aviso.clave, nota: 'El padre lo hará mañana' },
      { usuario: p.contador },
    );
    const { 0: visto } = await e.ok('get', `${CONC}/cuentas/${cuenta}/avisos`);
    expect(visto.visto).toMatchObject({ nota: 'El padre lo hará mañana', por: 'Contador Prueba' });
  });

  it('en el cierre de año, un banco sin conciliar solo advierte', async () => {
    await cuentaNueva();
    const gestion = await e.ok('post', 'contabilidad/gestiones', {
      fecha_inicio: '2025-01-01',
      fecha_fin: '2025-12-31',
    });
    const control = await e.ok('get', `contabilidad/gestiones/${gestion.id ?? gestion.id_gestion}/control`);
    const punto = JSON.stringify(control).match(/\{[^{}]*BANCO_SIN_CONCILIAR[^{}]*\}/)?.[0];
    expect(punto).toContain('ADVIERTE');
    expect(punto).toContain('"cantidad":12');
  });
});
