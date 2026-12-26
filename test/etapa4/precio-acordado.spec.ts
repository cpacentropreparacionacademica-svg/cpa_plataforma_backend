import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

const DESCUENTOS = '4.4.001';
const PROMO = { motivo_rebaja: 'PROMOCION' };

let s: Cobros;
beforeEach(async () => {
  s = await crearCobros('acordado');
  await s.e.sql(`UPDATE servicios_educativos.tarifa_clase SET precio_hora = 40`);
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

/** Dos horas a 40: la lista dice 80. */
const dictar = (alumnos: Fila[], opciones = {}) => s.dictar(alumnos, { inicio: '15:00', fin: '17:00', ...opciones });
const rechazo = async (alumno: Fila) => dictar([alumno], { soloCerrar: (cerrar: () => unknown) => cerrar() });
const versionDe = async (idCita: string) =>
  (await s.e.sql(`SELECT version_registro AS v FROM servicios_educativos.cita WHERE id_cita = $1`, [idCita]))[0].v;
const resolver = async (idCita: string, alumno: string, cuerpo: Fila, usuario = s.administracion, llave = clave()) =>
  s.e.llamar(
    'post',
    `agenda/citas/${idCita}/rebajas/resolver`,
    { version: await versionDe(idCita), id_estudiante: alumno, ...cuerpo },
    { usuario, clave: llave },
  );
const acordar = (ruta: string, usuario: number, cuerpo: Fila) =>
  s.e.llamar('put', `${ruta}/descuentos`, cuerpo, { usuario, clave: clave() });

describe('Precio acordado al cerrar', () => {
  it('setenta sobre ochenta: el tutor lo da, el contador lo ve y el asiento lo muestra aparte', async () => {
    const [a] = s.alumnos;
    const declarada = await dictar([{ id: a, total_acordado: '70', ...PROMO, efectivo: '70.00' }]);
    expect(declarada).toMatchObject({
      rebaja_por_autorizar: '0.00',
      alumnos: [
        {
          precio: '80.00',
          total_acordado: '70.00',
          descuento: '10.00',
          por_autorizar: '0.00',
          descuento_motivo: 'Promoción',
        },
      ],
    });
    expect(declarada.alumnos[0].descuento_por).toBeTruthy();
    expect((await s.confirmar(declarada)).status).toBe(200);
    expect([await s.saldo(DESCUENTOS), await s.saldo(`1.1.02.01.E${a}`)].map(Number).map(Math.abs)).toEqual([10, 0]);
    // El tutor cobra sus dos horas completas.
    const [{ segundos, descuento }] = await s.e.sql(
      `SELECT v.segundos::int, e.descuento_monto::text AS descuento FROM contabilidad.v_pendientes_pago_tutor v
         JOIN servicios_educativos.cita_estudiante e USING (id_cita)`,
    );
    expect([segundos, descuento]).toEqual([7200, '10.00']);
  });

  it.each([
    ['64.00', '16.00', '0.00'],
    ['63.99', '16.00', '0.01'],
    ['0', '16.00', '64.00'],
  ])('acordar %s: %s vale ya y %s espera autorización', async (total, descuento, por_autorizar) => {
    const declarada = await dictar([{ id: s.alumnos[0], total_acordado: total, ...PROMO, efectivo: total }]);
    expect(declarada.alumnos).toMatchObject([{ descuento, por_autorizar }]);
    expect(declarada.acciones.includes('CONFIRMAR')).toBe(por_autorizar === '0.00');
    expect(error(await s.confirmar(declarada))[1]).toBe(por_autorizar === '0.00' ? undefined : 'REBAJA_POR_AUTORIZAR');
  });

  it.each([
    [{ total_acordado: '80.01', ...PROMO, efectivo: '80.01' }, 422, 'ACORDADO_MAYOR_AL_PRECIO'],
    [{ total_acordado: '-1', ...PROMO }, 400, 'DATO_INVALIDO'],
    [{ total_acordado: '70', efectivo: '70' }, 400, 'DATO_OBLIGATORIO'],
    [{ total_acordado: '70', efectivo: '70', motivo_rebaja: 'OTRO' }, 400, 'DATO_OBLIGATORIO'],
    [{ total_acordado: '70', efectivo: '70', motivo_rebaja: 'NO_EXISTE' }, 422, 'REFERENCIA_INEXISTENTE'],
    [{ total_acordado: '70', ...PROMO, efectivo: '69.99' }, 422, 'DECLARACION_NO_CUADRA'],
    [{ efectivo: '70' }, 422, 'DECLARACION_NO_CUADRA'],
  ])('%j → %i %s y la clase sigue abierta', async (pago, status, codigo) => {
    expect(error((await rechazo({ id: s.alumnos[0], ...pago })) as never)).toEqual([status, codigo]);
    expect(
      await s.e.sql(`SELECT c.estado, e.descuento_monto FROM servicios_educativos.cita c
      JOIN servicios_educativos.cita_estudiante e USING (id_cita)`),
    ).toEqual([{ estado: 'EN_CURSO', descuento_monto: null }]);
  });

  it('en un grupo solo se rebaja a quien se le acordó; con paquete, las horas cubren lo acordado', async () => {
    const [a, b, c] = s.alumnos;
    await s.vender(a, { minutos: 120, precio: '80.00', efectivo: '80.00' });
    const declarada = await dictar([
      { id: a, total_acordado: '70', motivo_rebaja: 'HERMANOS', minutos_paquete: 120 },
      { id: b, efectivo: '80.00' },
      ...(c ? [{ id: c, debe: '80.00' }] : []),
    ]);
    expect(declarada.alumnos.map((x: Fila) => [x.descuento, x.valor_paquete, x.total_acordado])).toEqual([
      ['10.00', '70.00', '70.00'],
      ['0.00', '0.00', '80.00'],
      ...(c ? [['0.00', '0.00', '80.00']] : []),
    ]);
    expect((await s.confirmar(declarada)).status).toBe(200);
  });

  it('si faltó no hay rebaja, y reenviar el mismo cierre no la repite', async () => {
    const [a, b] = s.alumnos;
    const llave = clave();
    await s.reloj(`${LUNES}T15:00:00`);
    const cita = await s.crear({ hora_inicio: '15:00', hora_fin: '17:00', alumnos: [a, b] });
    const ruta = `tutor/citas/${cita.id_cita}`;
    await s.e.ok('post', `${ruta}/iniciar`, { version: 1 }, { usuario: s.ana, clave: clave() });
    await s.reloj(`${LUNES}T17:00:00`);
    const alumnos = [
      { id: a, falta: false, total_acordado: '70', ...PROMO, efectivo: '70.00' },
      { id: b, falta: true, total_acordado: '10', debe: '40.00' },
    ];
    const enviar = () =>
      s.e.llamar('post', `${ruta}/cerrar`, { version: 2, alumnos }, { usuario: s.ana, clave: llave });
    const [una, dos] = await Promise.all([enviar(), enviar()]);
    expect([una.status, dos.status]).toEqual([200, 200]);
    const { alumnos: lineas } = await s.declaracion(cita.id_cita);
    expect(lineas).toMatchObject([
      { descuento: '10.00', falta: false },
      { descuento: '0.00', por_autorizar: '0.00', falta: true, debe: '40.00' },
    ]);
    expect(await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.declaracion_cobro`)).toEqual([{ n: 1 }]);
    expect((await s.leer('rebajas')).totales).toMatchObject({ rebajas: 1, rebajado: '10.00' });
  });
});

describe('Lo que pasa del límite', () => {
  const pendiente = () => dictar([{ id: s.alumnos[0], total_acordado: '50', ...PROMO, efectivo: '50.00' }]);

  it('aprobada: es descuento, sin perder lo que el contador ya contó', async () => {
    const declarada = await pendiente();
    const { version_fila } = declarada;
    const recibido = { version_fila, efectivo_recibido: '50.00', qr_recibido: '0.00' };
    await s.e.ok('put', `contabilidad/declaraciones/${declarada.id}/recibido`, recibido, { usuario: s.contador });
    expect(await s.leer('declaraciones?rebaja=POR_AUTORIZAR')).toMatchObject({
      total: 1,
      resumen: { rebajas_por_autorizar: 1 },
    });
    expect((await resolver(declarada.id_cita, s.alumnos[0], { aprobar: true }, s.contador)).status).toBe(403);
    expect((await resolver(declarada.id_cita, s.alumnos[0], { aprobar: true })).status).toBe(200);
    const aprobada = await s.declaracion(declarada.id_cita);
    expect(aprobada).toMatchObject({
      version: 2,
      efectivo_recibido: '50.00',
      acciones: ['CONTAR', 'CONFIRMAR', 'OBSERVAR'],
      alumnos: [{ descuento: '30.00', por_autorizar: '0.00', debe: '0.00' }],
    });
    // El mismo asiento que se había propuesto.
    expect(aprobada.asiento_propuesto.lineas).toEqual(declarada.asiento_propuesto.lineas);
    expect((await s.confirmar(aprobada)).status).toBe(200);
    expect(error(await resolver(declarada.id_cita, s.alumnos[0], { aprobar: true }))[0]).toBe(409);
  });

  it('rechazada: pasa a deuda; el reintento y la carrera no la cambian dos veces', async () => {
    const [a] = s.alumnos;
    const declarada = await pendiente();
    const id = declarada.id_cita;
    expect(error(await resolver(id, a, { aprobar: false }))).toEqual([400, 'DATO_OBLIGATORIO']);
    const llave = clave();
    const no = { aprobar: false, motivo: 'Demasiado', version: await versionDe(id) };
    const respuestas = await Promise.all([
      resolver(id, a, no, s.administracion, llave),
      resolver(id, a, no, s.administracion, llave),
      resolver(id, a, { aprobar: true, version: no.version }),
    ]);
    expect(respuestas.filter(({ status }) => status === 409).length).toBeGreaterThanOrEqual(1);
    expect((await s.declaracion(id)).version).toBe(2);
    const { eventos } = await s.leer(`declaraciones/${declarada.id}/historial`);
    expect(eventos).toHaveLength(2);
    if (eventos[1].tipo === 'REBAJA_RECHAZADA') {
      expect(eventos[1].motivo).toBe('Demasiado');
      expect((await resolver(id, a, no, s.administracion, llave)).status).toBe(200);
      expect((await s.confirmar(await s.declaracion(id))).status).toBe(200);
      expect(await s.saldo(`1.1.02.01.E${a}`)).toBe('14.00');
    }
  });

  it('rechazar quita solo el exceso: 80 acordados en 50 dejan 16 de descuento y 14 de deuda, y así se asienta', async () => {
    const [a] = s.alumnos;
    const declarada = await pendiente();
    expect(declarada.alumnos).toMatchObject([{ descuento: '16.00', por_autorizar: '14.00', debe: '0.00' }]);
    expect((await resolver(declarada.id_cita, a, { aprobar: false, motivo: 'Demasiado' })).status).toBe(200);
    const rechazada = await s.declaracion(declarada.id_cita);
    expect(rechazada.alumnos).toMatchObject([
      { precio: '80.00', descuento: '16.00', por_autorizar: '0.00', debe: '14.00', efectivo: '50.00' },
    ]);
    expect((await s.confirmar(rechazada)).status).toBe(200);
    expect(await s.leer(`deudas/${a}`)).toMatchObject({ saldo: '14.00', pendientes: [{ saldo: '14.00' }] });
    expect([await s.saldo('4.1.01.001'), await s.saldo(DESCUENTOS)].map(Number).map(Math.abs)).toEqual([80, 16]);
    expect((await s.leer('rebajas')).totales).toMatchObject({ rebajado: '16.00', rechazado: '14.00' });
  });

  it('devuelta al tutor: abre con lo rechazado como deuda, y puede acordar otro total', async () => {
    const [a] = s.alumnos;
    const declarada = await pendiente();
    const ruta = `tutor/citas/${declarada.id_cita}`;
    await s.contaOk(`declaraciones/${declarada.id}/observar`, {
      version_fila: declarada.version_fila,
      motivo: 'Revisa el importe',
    });
    expect((await resolver(declarada.id_cita, a, { aprobar: false, motivo: 'Demasiado' })).status).toBe(200);
    expect(await s.declaracion(declarada.id_cita)).toMatchObject({ estado: 'OBSERVADA', alumnos: [{ debe: '14.00' }] });
    const abierto = await s.e.ok('post', `${ruta}/cierre`, {}, { usuario: s.ana, clave: clave() });
    expect(abierto.alumnos).toMatchObject([{ total_acordado: '64.00', efectivo: '50.00', debe: '14.00' }]);
    const corregir = async (datos: Fila) =>
      s.e.ok(
        'post',
        `${ruta}/corregir`,
        {
          version: await versionDe(declarada.id_cita),
          alumnos: [{ id: a, falta: false, efectivo: '50.00', ...datos }],
        },
        { usuario: s.ana, clave: clave() },
      );
    await corregir({ total_acordado: '75', motivo_rebaja: 'OTRO', detalle_rebaja: 'Trajo a su prima', debe: '25.00' });
    const corregida = await s.declaracion(declarada.id_cita);
    // El segundo acuerdo reemplaza al primero: no se suman.
    expect(corregida.alumnos).toMatchObject([
      { descuento: '5.00', debe: '25.00', descuento_motivo: 'Otro: Trajo a su prima' },
    ]);
    expect((await s.confirmar(corregida)).status).toBe(200);
  });

  it('nadie autoriza la rebaja que dio', async () => {
    const [a] = s.alumnos;
    const declarada = await pendiente();
    await s.e.sql(
      `INSERT INTO seguridad.usuario_rol (id_persona, id_rol) SELECT $1, id_rol FROM seguridad.rol WHERE codigo = 'ADMINISTRACION'`,
      [s.ana],
    );
    expect(error(await resolver(declarada.id_cita, a, { aprobar: true }, s.ana))).toEqual([
      403,
      'SEPARACION_DE_FUNCIONES',
    ]);
    const otra = await crearUsuario(s.e, ['ADMINISTRACION']);
    expect((await resolver(declarada.id_cita, a, { aprobar: true }, otra)).status).toBe(200);
  });

  it('ni saltándose la API se confirma con una rebaja sin decidir', async () => {
    const { id } = await pendiente();
    await expect(
      s.e.sql(
        `UPDATE contabilidad.declaracion_cobro SET estado = 'CONFIRMADA', efectivo_recibido = 50, qr_recibido = 0, contada_por = 1,
           confirmada_por = 1, confirmada_en = now(), fecha_contable = fecha WHERE id_declaracion = $1`,
        [id],
      ),
    ).rejects.toThrow(/rebaja por autorizar/);
  });

  it('el mes se cierra con ella pendiente solo con motivo; después se decide y se asienta', async () => {
    const [a] = s.alumnos;
    const declarada = await pendiente();
    await s.e.ok('post', 'contabilidad/reportes/periodos', { anio: 2027, mes: 3 }, { usuario: s.contador });
    const [{ id }] = await s.e.sql(
      `SELECT id_periodo AS id FROM contabilidad.periodo_contable WHERE codigo = '2027-03'`,
    );
    const cerrar = (cuerpo: Fila) =>
      s.e.llamar('post', `contabilidad/reportes/periodos/${id}/cerrar`, cuerpo, { usuario: s.contador });
    const { body } = await cerrar({});
    expect(body.error).toMatchObject({ code: 'DECLARACIONES_PENDIENTES', por_confirmar: 1, rebajas_por_autorizar: 1 });
    expect((await cerrar({ motivo_pendientes: 'Falta decidir una rebaja' })).status).toBeLessThan(300);
    await s.reloj('2027-04-02T09:00:00');
    expect((await resolver(declarada.id_cita, a, { aprobar: false, motivo: 'No corresponde' })).status).toBe(200);
    const resuelta = await s.declaracion(declarada.id_cita);
    expect((await s.confirmar(resuelta, { fecha_contable: '2027-04-02' })).status).toBe(200);
  });
});

describe('Acordar antes de cerrar y configurar', () => {
  it('el tutor lo anota al agendar; lo que pasa del límite espera a otra persona', async () => {
    const [a] = s.alumnos;
    const cita = await s.crear({ hora_inicio: '15:00', hora_fin: '17:00' });
    const id = { id_estudiante: a };
    const { body } = await acordar(`tutor/citas/${cita.id_cita}`, s.ana, {
      ...id,
      version: 1,
      total_acordado: '50',
      ...PROMO,
    });
    expect(body.data.alumnos[0]).toMatchObject({
      total_acordado: '50.00',
      descuento: { monto: '30.00', por_autorizar: '14.00', autorizado_por: null, motivo_rebaja: 'PROMOCION' },
    });
    // Más corta: la misma rebaja pesa más y se vuelve a calcular con el precio nuevo.
    const corta = await s.e.ok(
      'patch',
      `tutor/citas/${cita.id_cita}`,
      { version: 2, alcance: 'ESTA', cambios: { hora_fin: '16:00' } },
      { usuario: s.ana, clave: clave() },
    );
    expect(corta.citas[0].alumnos[0].descuento).toMatchObject({ monto: '30.00', por_autorizar: '22.00' });
    // Administración también acuerda, pero no se autoriza a sí misma.
    const nueva = await acordar(`agenda/citas/${cita.id_cita}`, s.administracion, {
      ...id,
      version: 3,
      total_acordado: '5',
      ...PROMO,
    });
    expect(nueva.body.data.alumnos[0].descuento).toMatchObject({ por_autorizar: '27.00', autorizado_por: null });
    expect(error(await resolver(cita.id_cita, a, { aprobar: true }))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    const otra = await crearUsuario(s.e, ['ADMINISTRACION']);
    const { body: resuelta } = await resolver(cita.id_cita, a, { aprobar: true }, otra);
    expect(resuelta.data.alumnos[0].descuento).toMatchObject({ por_autorizar: '0.00' });
    expect(resuelta.data.alumnos[0].descuento.autorizado_por).toBeTruthy();
    expect(
      (await acordar(`tutor/citas/${cita.id_cita}`, s.beto, { ...id, version: 5, total_acordado: '40' })).status,
    ).toBe(404);
  });

  it('coordinación acuerda al agendar: hasta el límite rige ya; por encima lo decide administración', async () => {
    const [a] = s.alumnos;
    const cita = await s.crear({ hora_inicio: '15:00', hora_fin: '17:00' });
    const ruta = `agenda/citas/${cita.id_cita}`;
    const cuerpo = (version: number, total_acordado: string, motivo: Fila = PROMO) => ({
      ...{ id_estudiante: a, version, total_acordado },
      ...motivo,
    });
    expect(error(await acordar(ruta, s.coordinacion, cuerpo(1, '64', {})))).toEqual([400, 'DATO_OBLIGATORIO']);
    const justo = (await acordar(ruta, s.coordinacion, cuerpo(1, '64'))).body.data;
    expect(justo.alumnos[0].descuento).toMatchObject({ monto: '16.00', por_autorizar: '0.00' });
    expect(justo.acciones).toContain('DESCONTAR');
    const pasa = (await acordar(ruta, s.coordinacion, cuerpo(2, '50'))).body.data;
    expect(pasa.alumnos[0].descuento).toMatchObject({ monto: '30.00', por_autorizar: '14.00' });
    // No es su función, y tampoco si además tuviera el rol: la acordó.
    expect((await resolver(cita.id_cita, a, { aprobar: true }, s.coordinacion)).status).toBe(403);
    await s.e.sql(
      `INSERT INTO seguridad.usuario_rol (id_persona, id_rol) SELECT $1, id_rol FROM seguridad.rol WHERE codigo = 'ADMINISTRACION'`,
      [s.coordinacion],
    );
    expect(error(await resolver(cita.id_cita, a, { aprobar: true }, s.coordinacion))).toEqual([
      ...[403, 'SEPARACION_DE_FUNCIONES'],
    ]);
    // El límite es el configurado, no un 20 fijo.
    await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET rebaja_maxima_porcentaje = 10`);
    const menos = (await acordar(ruta, s.coordinacion, cuerpo(3, '64'))).body.data;
    expect(menos.alumnos[0].descuento).toMatchObject({ por_autorizar: '8.00' });
    for (const usuario of [s.contador, await crearUsuario(s.e, ['CAJERO'])]) {
      expect((await acordar(ruta, usuario, cuerpo(4, '70'))).status).toBe(403);
    }
  });

  it('rechazada antes de cerrar: queda lo que permite el límite y el alumno paga el resto', async () => {
    const [a] = s.alumnos;
    const cita = await s.crear({ hora_inicio: '15:00', hora_fin: '17:00' });
    const acuerdo = { id_estudiante: a, version: 1, total_acordado: '50', ...PROMO };
    expect((await acordar(`agenda/citas/${cita.id_cita}`, s.coordinacion, acuerdo)).status).toBe(200);
    const { body } = await resolver(cita.id_cita, a, { aprobar: false, motivo: 'Demasiado' });
    expect(body.data.alumnos[0]).toMatchObject({
      total_acordado: '64.00',
      descuento: { monto: '16.00', por_autorizar: '0.00' },
    });
  });

  it('el límite y los motivos se cambian, y lo ya acordado no se mueve', async () => {
    const [a, b] = s.alumnos;
    await dictar([{ id: a, total_acordado: '64', ...PROMO, efectivo: '64.00' }]);
    await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET rebaja_maxima_porcentaje = 10`);
    const usuario = s.administracion;
    await s.e.ok(
      'post',
      'servicios_educativos/motivo-rebaja',
      { codigo: 'BECA', etiqueta: 'Beca', orden: 5 },
      { usuario },
    );
    const configuracion = await s.e.ok('get', 'tutor/configuracion', undefined, { usuario: s.ana });
    expect(configuracion.reglas.rebaja_maxima_porcentaje).toBe(10);
    expect(configuracion.motivos_rebaja.map(({ valor }: Fila) => valor)).toEqual([
      ...['PROMOCION', 'CLIENTE_FRECUENTE', 'HERMANOS', 'OTRO', 'BECA'],
    ]);
    await dictar([{ id: b, total_acordado: '64', motivo_rebaja: 'BECA', efectivo: '64.00' }], { fecha: '2027-03-02' });
    const { totales, por_tutor, rebajas } = await s.leer('rebajas?desde=2027-03-01&hasta=2027-03-31');
    expect(totales).toEqual({
      ...{ rebajas: 2, precio_de_lista: '160.00', rebajado: '32.00', por_autorizar: '8.00', rechazado: '0.00' },
    });
    expect(por_tutor).toMatchObject([{ id: s.tutorAna, rebajas: 2, rebajado: '32.00' }]);
    expect(rebajas.map(({ estado, motivo }: Fila) => [estado, motivo])).toEqual([
      ['POR_AUTORIZAR', 'Beca'],
      ['DENTRO_DEL_LIMITE', 'Promoción'],
    ]);
    expect((await s.leer('rebajas?estado=POR_AUTORIZAR')).rebajas).toHaveLength(1);
  });
});
