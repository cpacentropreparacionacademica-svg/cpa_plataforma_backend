import { randomUUID } from 'crypto';
import { cerrarMes, error } from '../etapa4/cobros';
import type { Fila } from '../etapa1/entorno';
import { crearEstudiante } from '../etapa1/datos';
import { fijarHoy } from '../etapa5/comun';
import { crearCuentaBancaria, csv, QR, subir } from '../etapa5/conciliacion/comun';
import { crearCursos, Cursos } from './cursos';

jest.setTimeout(240000);

let s: Cursos;
let curso: string;
const alumno = async () => String(await crearEstudiante(s.e));
const INGRESO = '4.1.02.001';

beforeAll(async () => {
  s = await crearCursos('matriculas');
  curso = await s.curso({ curso: { nombre: 'Curso de prueba', cupo: 200 } });
});
afterEach(() => s.cuadra());
afterAll(() => s?.e.cerrar());

const conCobro = (id: string, cobro?: Fila, mas: Fila = {}) => ({
  id_curso_version: curso,
  id_estudiante: id,
  cobro,
  ...mas,
});

describe('Matricular genera su cobro', () => {
  it('en efectivo: espera a contabilidad y solo entonces entra a los libros', async () => {
    const id = await alumno();
    const antes = await s.saldo(INGRESO);
    const { id_inscripcion, numero_declaracion } = await s.matricular(curso, id);
    expect(numero_declaracion).toMatch(/^DC-/);
    const vista = await s.ver(id_inscripcion);
    expect(vista).toMatchObject({
      estado_cobro: 'POR_CONFIRMAR',
      precio: '400.00',
      cobro: { efectivo: '400.00', debe: '0.00' },
    });
    expect(await s.saldo(INGRESO)).toBe(antes);

    const dc = await s.dc(id_inscripcion);
    expect(dc).toMatchObject({ origen: 'MATRICULA', tutor: null, materia: null, curso: { nombre: 'Curso de prueba' } });
    expect((await s.confirmar(dc)).status).toBe(200);
    expect(Number(await s.saldo(INGRESO)) - Number(antes)).toBe(400);
    expect(await s.debe(id)).toBe('0.00');
  });

  it('una parte y el resto debiendo: la deuda se cobra en «Deudas de alumnos»', async () => {
    const id = await alumno();
    const { id_inscripcion } = await s.matricular(curso, id, { efectivo: '150', debe: '250' });
    expect(await s.debe(id)).toBe('0.00');
    const { body } = await s.confirmar(await s.dc(id_inscripcion));
    expect(body.data.estado).toBe('CONFIRMADA');
    expect(await s.debe(id)).toBe('250.00');
    const lista = await s.leer('deudas');
    expect(JSON.stringify(lista)).toContain(`"${id}"`);
    const cobro = await s.conta(`deudas/${id}/cobros`, { efectivo: '250.00' });
    expect(cobro.status).toBe(201);
    expect(await s.debe(id)).toBe('0.00');
    // Con la deuda ya cobrada, primero se anula ese recibo.
    expect(
      error(
        await s.conta(`declaraciones/${(await s.dc(id_inscripcion)).id}/anular-matricula`, { motivo: 'Se equivocó' }),
      ),
    ).toEqual([409, 'DOCUMENTO_CON_COBROS']);
    expect((await s.ver(id_inscripcion)).estado_cobro).toBe('CONFIRMADA');
  });

  it('por QR, con el mismo control de comprobantes que las clases', async () => {
    const [uno, dos] = [await alumno(), await alumno()];
    await s.matricular(curso, uno, { qr: '400', referencia_qr: 'QR-CURSO-1', qr_total: '800' });
    const ajeno = await s.reg('matricula', conCobro(dos, { qr: '400', referencia_qr: '' }));
    expect([...error(ajeno), ajeno.body.error.field]).toEqual([400, 'DATO_OBLIGATORIO', 'cobro.referencia_qr']);
    await s.matricular(curso, dos, { qr: '400', referencia_qr: 'QR-CURSO-1' });
    const tres = await s.reg('matricula', conCobro(await alumno(), { qr: '400', referencia_qr: 'QR-CURSO-1' }));
    expect(tres.status).toBeGreaterThanOrEqual(400);
  });

  it('si el extracto ya cubre los días en que debía llegar y no está, no se confirma', async () => {
    const { id_inscripcion } = await s.matricular(curso, await alumno(), { qr: '400', referencia_qr: 'QR-NO-LLEGO' });
    const dc = await s.dc(id_inscripcion);
    expect(dc.en_banco).toBeNull();
    const [{ dia }] = await s.e.sql(`SELECT ($1::date + 8)::text AS dia`, [dc.fecha]);
    fijarHoy(`${dia}T10:00:00-04:00`);
    try {
      const cuenta = await crearCuentaBancaria(s.e, s.contador, [QR]);
      await subir(s.e, cuenta, csv([[dc.fecha, '5550001', 'OTRO ABONO', 10]]), s.contador, {
        hasta: (await s.e.sql(`SELECT ($1::date + 7)::text AS dia`, [dc.fecha]))[0].dia,
      });
      const vista = await s.dc(id_inscripcion);
      expect(vista.en_banco).toBe(false);
      expect(vista.acciones).not.toContain('CONFIRMAR');
      expect(error(await s.confirmar(vista))).toEqual([409, 'QR_NO_ESTA_EN_EL_BANCO']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('usa el saldo a favor, y lo apartado no se ofrece dos veces', async () => {
    const id = await alumno();
    await s.darSaldo(id, 100);
    const opciones = () =>
      s.e.ok('get', `registros/matricula/opciones?id_estudiante=${id}`, undefined, { usuario: s.coordinacion });
    expect((await opciones()).saldo_a_favor).toBe('100.00');
    const { id_inscripcion } = await s.matricular(curso, id, { saldo_a_favor: '100', efectivo: '300' });
    expect((await opciones()).saldo_a_favor).toBe('0.00');
    const otro = await s.curso({ id_tutor: null });
    const { status, body } = await s.reg('matricula', {
      ...conCobro(id, { saldo_a_favor: '100', debe: '300' }),
      id_curso_version: otro,
    });
    expect([status, body.error.field]).toEqual([expect.any(Number), 'cobro.saldo_a_favor']);
    expect(status).toBeGreaterThanOrEqual(409);
    expect((await s.confirmar(await s.dc(id_inscripcion))).status).toBe(200);
  });

  it('sin decir cómo paga, o si no suma, no guarda nada', async () => {
    const id = await alumno();
    const intento = async (cobro?: Fila) => {
      const r = await s.reg('matricula', conCobro(id, cobro));
      return [...error(r), r.body.error.field];
    };
    expect(await intento()).toEqual([400, 'DATO_OBLIGATORIO', 'cobro']);
    expect(await intento({ efectivo: '300' })).toEqual([422, 'DECLARACION_NO_CUADRA', 'cobro']);
    expect(await intento({ efectivo: '500' })).toEqual([422, 'DECLARACION_NO_CUADRA', 'cobro']);
    expect(await intento({ total_acordado: '401', efectivo: '401' })).toEqual([
      422,
      'ACORDADO_MAYOR_AL_PRECIO',
      'cobro.total_acordado',
    ]);
    expect(
      await s.e.sql('SELECT 1 FROM servicios_educativos.inscripcion_curso WHERE id_estudiante = $1', [id]),
    ).toEqual([]);
  });

  it('un curso gratuito no cobra, y uno sin precio pide ponérselo', async () => {
    const gratis = await s.curso({ precio: '0', id_tutor: null });
    const { id_inscripcion, numero_declaracion } = await s.matricular(gratis, await alumno(), {});
    expect(numero_declaracion).toBeNull();
    expect((await s.ver(id_inscripcion)).estado_cobro).toBe('GRATUITA');
    const sinPrecio = await s.curso({ precio: null, id_tutor: null });
    expect(error(await s.reg('matricula', { ...conCobro(await alumno(), {}), id_curso_version: sinPrecio }))).toEqual([
      422,
      'CURSO_SIN_PRECIO',
    ]);
  });

  it('el doble envío y dos ventanas a la vez dejan una matrícula y un cobro', async () => {
    const [id, clave] = [await alumno(), randomUUID()];
    const cuerpo = conCobro(id, { efectivo: '400' });
    const mismos = await Promise.all([1, 2, 3].map(() => s.reg('matricula', cuerpo, s.coordinacion, clave)));
    expect(
      new Set(mismos.filter(({ status }) => status === 201).map(({ body }) => body.data.numero_declaracion)).size,
    ).toBe(1);
    const otros = await Promise.all([1, 2, 3].map(() => s.reg('matricula', cuerpo)));
    expect(otros.map(error)).toEqual(Array(3).fill([409, 'YA_EXISTE']));
    expect(
      await s.e.sql(
        `SELECT COUNT(*)::int AS n FROM contabilidad.declaracion_alumno a JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version) WHERE a.id_estudiante = $1`,
        [id],
      ),
    ).toEqual([{ n: 1 }]);
  });
});

describe('Quién puede', () => {
  it('cada rol hace lo suyo y nadie confirma lo que cobró', async () => {
    for (const usuario of [s.contador, s.ana])
      expect((await s.reg('matricula', conCobro(await alumno(), { efectivo: '400' }), usuario)).status).toBe(403);
    const { id_inscripcion } = await s.matricular(curso, await alumno(), { efectivo: '400' }, s.direccion);
    const dc = await s.leer(`declaraciones/${(await s.ver(id_inscripcion)).cobro.id}`, s.contador);
    expect(error(await s.confirmar(dc, {}, s.coordinacion))[0]).toBe(403);
    expect((await s.confirmar(dc, {}, s.direccion)).status).toBe(403);
    expect((await s.confirmar(dc)).status).toBe(200);
  });

  it('lo que cobra administración entra en su caja; lo de coordinación se entrega a contabilidad', async () => {
    const enCaja = async (id: string) =>
      (
        await s.e.sql(
          `SELECT COALESCE(SUM(efectivo), 0)::text AS n FROM contabilidad.caja_paquete k JOIN contabilidad.declaracion_cobro d USING (id_declaracion) WHERE d.id_inscripcion = $1`,
          [id],
        )
      )[0].n;
    const deAdministracion = await s.matricular(curso, await alumno(), { efectivo: '400' }, s.administracion);
    expect(Number(await enCaja(deAdministracion.id_inscripcion))).toBe(400);
    const deCoordinacion = await s.matricular(curso, await alumno());
    expect(Number(await enCaja(deCoordinacion.id_inscripcion))).toBe(0);
    expect(
      (await s.reg(`matriculas/${deAdministracion.id_inscripcion}/anular`, { motivo: 'Se equivocó' }, s.administracion))
        .status,
    ).toBe(200);
    expect(Number(await enCaja(deAdministracion.id_inscripcion))).toBe(0);
  });
});

describe('Rebajas', () => {
  const porque = { motivo_rebaja: 'HERMANOS' };

  it('hasta el 20 % rige sola; pide motivo', async () => {
    const id = await alumno();
    const sin = await s.reg('matricula', conCobro(id, { total_acordado: '320', efectivo: '320' }));
    expect([...error(sin), sin.body.error.field]).toEqual([400, 'DATO_OBLIGATORIO', 'cobro.motivo_rebaja']);
    const { id_inscripcion } = await s.matricular(curso, id, { total_acordado: '320', efectivo: '320', ...porque });
    expect(await s.ver(id_inscripcion)).toMatchObject({
      rebaja: '80.00',
      por_autorizar: '0.00',
      total_acordado: '320.00',
    });
    expect((await s.confirmar(await s.dc(id_inscripcion))).status).toBe(200);
  });

  it('más del límite la autoriza otra persona, y rechazada es deuda', async () => {
    const id = await alumno();
    const { id_inscripcion } = await s.matricular(
      curso,
      id,
      { total_acordado: '200', efectivo: '200', ...porque },
      s.administracion,
    );
    expect(await s.ver(id_inscripcion)).toMatchObject({ por_autorizar: '120.00' });
    const dc = await s.dc(id_inscripcion);
    expect((await s.confirmar(dc)).status).toBeGreaterThanOrEqual(409);
    const { version_fila } = (await s.ver(id_inscripcion)).cobro;
    const resolver = (usuario: number, cuerpo: Fila = {}) =>
      s.reg(
        `matriculas/${id_inscripcion}/rebaja`,
        { version_fila, aprobar: false, motivo: 'Es mucho', ...cuerpo },
        usuario,
      );
    expect((await resolver(s.coordinacion)).status).toBe(403);
    expect(error(await resolver(s.administracion))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    const dos = await Promise.all([resolver(s.administracion2), resolver(s.administracion2, { aprobar: true })]);
    expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
    const final = await s.ver(id_inscripcion);
    const rechazada = dos[0].status === 200;
    expect(final).toMatchObject(
      rechazada
        ? { rebaja: '80.00', rechazado: '120.00', cobro: { debe: '120.00' } }
        : { rebaja: '200.00', cobro: { debe: '0.00' } },
    );
    expect((await s.confirmar(await s.dc(id_inscripcion))).status).toBe(200);
    expect(await s.debe(id)).toBe(rechazada ? '120.00' : '0.00');
    const { rebajas } = await s.leer('rebajas');
    expect(rebajas.filter((r: Fila) => r.origen === 'MATRICULA').length).toBeGreaterThan(0);
  });
});

describe('Corregir, anular y dar de baja', () => {
  it('si el efectivo no coincide se observa y coordinación corrige', async () => {
    const { id_inscripcion } = await s.matricular(curso, await alumno());
    const dc = await s.dc(id_inscripcion);
    expect(error(await s.confirmar(dc, { efectivo_recibido: '350.00' }))).toEqual([422, 'IMPORTE_NO_COINCIDE']);
    expect(
      (await s.conta(`declaraciones/${dc.id}/observar`, { version_fila: dc.version_fila, motivo: 'Entregó 350' }))
        .status,
    ).toBe(200);
    const vista = await s.ver(id_inscripcion);
    expect(vista).toMatchObject({ estado_cobro: 'OBSERVADA', acciones: expect.arrayContaining(['CORREGIR']) });
    const corregir = (version_fila: number) =>
      s.reg(`matriculas/${id_inscripcion}/corregir-cobro`, { version_fila, cobro: { efectivo: '350', debe: '50' } });
    expect(error(await corregir(1))).toEqual([409, 'VERSION_DESACTUALIZADA']);
    expect((await corregir(vista.cobro.version_fila)).status).toBe(200);
    expect((await s.confirmar(await s.dc(id_inscripcion))).status).toBe(200);
  });

  it('lo confirmado lo anula contabilidad: vuelve atrás el asiento y queda la historia', async () => {
    const id = await alumno();
    const antes = await s.saldo(INGRESO);
    const { id_inscripcion } = await s.matricular(curso, id, { efectivo: '100', debe: '300' });
    const dc = await s.dc(id_inscripcion);
    await s.confirmar(dc);
    const anular = `matriculas/${id_inscripcion}/anular`;
    expect(error(await s.reg(anular, { motivo: 'No vino' }))).toEqual([409, 'COBRO_CONFIRMADO']);
    const dos = await Promise.all(
      [1, 2].map(() => s.conta(`declaraciones/${dc.id}/anular-matricula`, { motivo: 'No vino' })),
    );
    expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await s.saldo(INGRESO)).toBe(antes);
    expect(await s.debe(id)).toBe('0.00');
    expect(await s.ver(id_inscripcion)).toMatchObject({ estado_cobro: 'ANULADA', acciones: [] });
    expect((await s.leer(`declaraciones/${dc.id}`)).estado).toBe('RETIRADA');
    // Puede volver a matricularse, con otro cobro.
    const vuelve = await s.matricular(curso, id, { debe: '400' });
    expect(vuelve.id_inscripcion).toBe(id_inscripcion);
    expect(vuelve.numero_declaracion).not.toBe(dc.numero);
  });

  it('quien ya asistió no se anula: se da de baja y su cobro no cambia', async () => {
    const id = await alumno();
    const { id_inscripcion, numero_declaracion } = await s.matricular(curso, id, { debe: '400' });
    await s.e.sql(
      `INSERT INTO servicios_educativos.asistencia_clase_curso (id_clase_curso, id_estudiante, estado_asistencia)
       SELECT MIN(id_clase_curso), $2, 'Asistió' FROM servicios_educativos.clase_curso WHERE id_curso_version = $1`,
      [curso, id],
    );
    const motivo = { motivo: 'Se mudó' };
    expect(error(await s.reg(`matriculas/${id_inscripcion}/anular`, motivo))).toEqual([409, 'ALUMNO_YA_ASISTIO']);
    expect((await s.reg(`matriculas/${id_inscripcion}/baja`, motivo)).status).toBe(200);
    expect(await s.ver(id_inscripcion)).toMatchObject({ estado: 'RETIRADA', estado_cobro: 'POR_CONFIRMAR' });
    expect(error(await s.reg('matricula', conCobro(id, { debe: '400' })))).toEqual([409, 'MATRICULA_CON_COBRO']);
    const vuelve = await s.reg('matricula', conCobro(id, undefined, { reincorporar: true }));
    expect(vuelve.body.data.numero_declaracion).toBe(numero_declaracion);
  });

  it('los datos de una matrícula con cobro no se cambian por fuera', async () => {
    const { id_inscripcion } = await s.matricular(curso, await alumno());
    const sql = (cambio: string) =>
      s.e.sql(`UPDATE servicios_educativos.inscripcion_curso SET ${cambio} WHERE id_inscripcion = $1`, [
        id_inscripcion,
      ]);
    await expect(sql('precio = 1')).rejects.toThrow(/se cambian desde la matrícula/);
    await expect(sql(`estado_registro = 'Inactivo'`)).rejects.toThrow(/anúlala desde la matrícula/);
    await expect(
      s.e.sql('DELETE FROM servicios_educativos.inscripcion_curso WHERE id_inscripcion = $1', [id_inscripcion]),
    ).rejects.toThrow();
    const porCrud = await s.e.llamar(
      'patch',
      `servicios_educativos/inscripcion-curso/${id_inscripcion}`,
      { estado_registro: 'Inactivo' },
      {
        usuario: s.administracion,
      },
    );
    expect(error(porCrud)).toEqual([409, 'MATRICULA_CON_COBRO']);
  });
});

describe('Matrículas anteriores', () => {
  const anterior = async () => {
    const [{ id }] = await s.e.sql(
      `INSERT INTO servicios_educativos.inscripcion_curso (id_curso_version, id_estudiante, fecha_inscripcion) VALUES ($1, $2, '2026-11-02') RETURNING id_inscripcion::text AS id`,
      [curso, await alumno()],
    );
    return id as string;
  };

  it('no se cobran solas: se ven sin cobro y alguien decide', async () => {
    const [cobrada, perdonada] = [await anterior(), await anterior()];
    const { body } = await s.e.llamar('get', 'registros/matriculas?cobro=SIN_COBRO', undefined, {
      usuario: s.coordinacion,
    });
    expect(body.data.map(({ id }: Fila) => id)).toEqual(expect.arrayContaining([cobrada, perdonada]));
    expect(body.resumen.sin_cobro).toBe(2);
    expect((await s.reg(`matriculas/${cobrada}/cobro`, { cobro: { debe: '400' } })).status).toBe(200);
    expect((await s.ver(cobrada)).cobro.fecha).toBe('2027-03-01');
    expect(error(await s.reg(`matriculas/${cobrada}/cobro`, { cobro: { debe: '400' } }))).toEqual([
      409,
      'MATRICULA_CON_COBRO',
    ]);
    const no = (usuario: number) => s.reg(`matriculas/${perdonada}/sin-cobro`, { motivo: 'Ya pagó en 2026' }, usuario);
    expect((await no(s.coordinacion)).status).toBe(403);
    expect((await no(s.administracion)).status).toBe(200);
    expect(await s.ver(perdonada)).toMatchObject({
      estado_cobro: 'NO_CORRESPONDE',
      sin_cobro_motivo: 'Ya pagó en 2026',
    });
  });

  it('quien matriculó no decide que no se cobre: lo decide otra persona', async () => {
    const id = await anterior();
    await s.e.sql(
      `UPDATE servicios_educativos.inscripcion_curso SET id_usuario_creador = $2 WHERE id_inscripcion = $1`,
      [id, s.administracion],
    );
    const no = (usuario: number) => s.reg(`matriculas/${id}/sin-cobro`, { motivo: 'Beca' }, usuario);
    const propia = await s.ver(id);
    expect(propia.acciones).not.toContain('NO_COBRAR');
    expect(propia).not.toHaveProperty('id_matriculada_por');
    expect(error(await no(s.administracion))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    expect((await s.ver(id)).estado_cobro).toBe('SIN_COBRO');
    expect((await s.ver(id, s.administracion2)).acciones).toContain('NO_COBRAR');
    expect((await no(s.administracion2)).status).toBe(200);
    expect((await s.ver(id)).estado_cobro).toBe('NO_CORRESPONDE');
  });
});

describe('Meses y años cerrados', () => {
  it('con el mes cerrado no se matricula ni se confirma en él; después sí, con otra fecha', async () => {
    const largo = await s.curso({ id_tutor: null, fecha_inicio: '2027-05-01', fecha_fin: '2027-08-31' });
    await s.reloj('2027-05-31T09:00:00');
    const { id_inscripcion } = await s.matricular(largo, await alumno());
    const dc = await s.dc(id_inscripcion);
    await cerrarMes(s, '2027-05-01');
    const nueva = { ...conCobro(await alumno(), { efectivo: '400' }), id_curso_version: largo };
    expect((await s.reg('matricula', nueva)).status).toBe(409);
    expect((await s.confirmar(dc)).status).toBe(409);
    await s.reloj('2027-06-02T09:00:00');
    expect((await s.reg('matricula', nueva)).status).toBe(201);
    expect((await s.confirmar(dc, { fecha_contable: '2027-06-02' })).status).toBe(200);
  });

  it('con el año cerrado no se matricula, ni se confirma ni se anula lo de ese año', async () => {
    const largo = await s.curso({ id_tutor: null, fecha_inicio: '2027-06-01', fecha_fin: '2027-08-31' });
    const [una, otra] = [await s.matricular(largo, await alumno()), await s.matricular(largo, await alumno())];
    expect((await s.confirmar(await s.dc(una.id_inscripcion))).status).toBe(200);
    const [porConfirmar, mayor] = [await s.dc(otra.id_inscripcion), await s.saldo(INGRESO)];
    await s.e.db.transaction(async (manager) => {
      await manager.query(`SET LOCAL session_replication_role = replica`);
      await manager.query(
        `INSERT INTO contabilidad.gestion_contable (fecha_inicio, fecha_fin, estado) VALUES ('2027-01-01', '2027-12-31', 'CERRADA')`,
      );
    });
    await cerrarMes(s, '2027-06-01');
    const nueva = { ...conCobro(await alumno(), { efectivo: '400' }), id_curso_version: largo };
    expect((await s.reg('matricula', nueva)).status).toBe(409);
    expect((await s.confirmar(porConfirmar)).status).toBe(409);
    const { id } = await s.dc(una.id_inscripcion);
    expect((await s.conta(`declaraciones/${id}/anular-matricula`, { motivo: 'Se equivocó' })).status).toBe(409);
    expect(await s.saldo(INGRESO)).toBe(mayor);
  });
});
