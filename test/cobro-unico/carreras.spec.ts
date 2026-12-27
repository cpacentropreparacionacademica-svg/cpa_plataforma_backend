import type { Response } from 'supertest';
import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { cerrarMes } from '../etapa4/cobros';
import { REGLAS } from './reglas';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(900000);

const RONDAS = Number(process.env.RONDAS ?? 4);
const rondas = Array.from({ length: RONDAS }, (_, i) => i);
const motivo = 'A la vez';
const DIA = 86_400_000;
const iso = (dia: number) => new Date(dia).toISOString().slice(0, 10);

/** Todos a la vez sobre lo mismo: gana quien puede ganar, los demás reciben por qué no, y los libros cuadran. */
describe('Carreras por lo mismo', () => {
  let s: Ventanilla;
  let dictadas = 0;
  beforeAll(async () => {
    s = await abrirVentanilla('cobro_carreras');
  });
  afterAll(async () => {
    try {
      const trabas = `SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()`;
      expect(await s.e.sql(trabas)).toEqual([{ deadlocks: 0 }]);
    } finally {
      await s?.e.cerrar();
    }
  });

  /** Los códigos de cada respuesta, después de mirar que todo quedó en regla. */
  const correr = async (...envios: Array<PromiseLike<Response>>): Promise<string[]> => {
    const codigos = (await Promise.all(envios)).map(({ status, body }) => {
      expect([status < 500, body.error]).toEqual([true, body.error]);
      return status < 300 ? 'ok' : (body.error.code as string);
    });
    const mal: Record<string, unknown> = await descuadres(s.e);
    for (const [regla, consulta] of Object.entries(REGLAS)) {
      const filas = await s.e.sql(consulta);
      if (filas.length) mal[regla] = filas.slice(0, 3);
    }
    expect([codigos, mal]).toEqual([codigos, {}]);
    return codigos;
  };
  const ganaron = (codigos: string[]) => codigos.filter((codigo) => codigo === 'ok').length;
  /** Otra clase dictada cada vez: cinco por día, sin domingos. */
  const deuda = async (): Promise<string> => {
    dictadas += 1;
    const dias = Math.floor(dictadas / 5);
    const fecha = iso(Date.UTC(2027, 2, 1) + DIA * (dias + Math.floor(dias / 6)));
    return (await s.deber(s.a, { fecha, ...HORAS[dictadas % 5] })).id_partida;
  };
  const pagar = (id_partida: string, importe = '105.00') => ({
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'DEUDA', id_partida, importe }], efectivo: importe, es_otra: true },
  });
  const anticipo = (importe: string, alumno = s.a) => ({
    ...{ id_estudiante: alumno, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe, es_otra: true },
  });

  it.each(rondas)('la misma deuda: dos cajas, la ruta de antes, un castigo y una rebaja (%i)', async () => {
    const id_partida = await deuda();
    const entera = [{ id_partida, importe: '105.00' }];
    const codigos = await correr(
      s.cobrar(pagar(id_partida)),
      s.cobrar(pagar(id_partida), s.cajero2),
      s.conta(`deudas/${s.a}/cobros`, { efectivo: '105.00', aplicar: entera, es_otra: true }),
      s.caja('rebajas', { id_partida, importe: '10.00', motivo, es_otra: true }),
      s.conta('castigos', { id_estudiante: s.a, partidas: entera, motivo }),
    );
    // Proponer un castigo no aparta nada: puede salir bien antes de que otro cobre.
    expect(ganaron(codigos.slice(0, 4))).toBe(1);
  });

  it.each(rondas)('el mismo cobro: check, corregir, anular, observar y check entre varios (%i)', async () => {
    const id_partida = await deuda();
    const { id, version_fila } = await s.cobrarOk(pagar(id_partida));
    await correr(
      s.revisar(id),
      s.caja(`cobros/${id}/corregir`, { ...pagar(id_partida, '50.00'), motivo, version_fila }),
      s.caja(`cobros/${id}/anular`, { motivo, version_fila }),
      s.conta(`cobros/${id}/observar`, { motivo }),
      s.conta('por-revisar/check', { documentos: [{ tipo: 'COBRO', id, version_fila }] }, s.contador2),
    );
    const checks = await s.e.sql(
      `SELECT 1 FROM contabilidad.cobro_caja_evento WHERE id_cobro = $1 AND tipo = 'REVISADO'`,
      [id],
    );
    expect(checks.length).toBeLessThanOrEqual(1);
  });

  it.each(rondas)('anular lo revisado y revertir su asiento: una sola vez (%i)', async () => {
    const { id } = await s.cobrarOk(pagar(await deuda()));
    expect((await s.revisar(id)).status).toBe(200);
    const { id_asiento } = await s.leer(`cobros/${id}`);
    const codigos = await correr(
      s.conta(`cobros/${id}/anular`, { motivo, fuera_de_caja: motivo }),
      s.conta(`transaccion/${id_asiento}/revert`, { motivo }, s.contador2),
    );
    expect(ganaron(codigos)).toBe(1);
  });

  it.each(rondas)('el mismo saldo: dos cajas, una devolución y anular de dónde salió (%i)', async () => {
    const [una, otra] = [await deuda(), await deuda()];
    // Sin nada de antes: solo hay estos Bs 105.
    const { disponible } = (await s.leer(`deudas/${s.a}`)).saldo_a_favor;
    if (Number(disponible)) {
      await s.contaOk(`deudas/${s.a}/devoluciones`, {
        importe: disponible,
        motivo,
        es_otra: true,
        fuera_de_caja: 'Lo entregó dirección',
      });
    }
    const { id } = await s.cobrarOk(anticipo('105.00'));
    expect((await s.revisar(id)).status).toBe(200);
    const con = (id_partida: string, quien: number) =>
      s.cobrar({ ...pagar(id_partida), efectivo: '0.00', saldo_a_favor: '105.00' }, quien);
    const codigos = await correr(
      con(una, s.cajero),
      con(otra, s.cajero2),
      s.conta(`deudas/${s.a}/devoluciones`, {
        importe: '105.00',
        motivo,
        es_otra: true,
        fuera_de_caja: 'Lo entregó dirección',
      }),
      s.conta(`cobros/${id}/anular`, { motivo, fuera_de_caja: motivo }),
    );
    expect(ganaron(codigos)).toBe(1);
  });

  it.each(rondas)('el mismo pago por QR: anular dejándolo a favor, revertir y volver a usarlo (%i)', async (ronda) => {
    const pago = { qr: '40.00', referencia_qr: `QR-CARRERA-${ronda}`, efectivo: '0.00' };
    const { id } = await s.cobrarOk({ ...anticipo('40.00', s.b), ...pago });
    expect((await s.revisar(id)).status).toBe(200);
    const { id_asiento } = await s.leer(`cobros/${id}`);
    const codigos = await correr(
      s.conta(`cobros/${id}/anular`, { motivo, qr_a_favor: true }),
      s.conta(`transaccion/${id_asiento}/revert`, { motivo }, s.contador2),
      s.cobrar({ ...anticipo('40.00', s.b), ...pago }),
    );
    expect(ganaron(codigos.slice(0, 2))).toBe(1);
    const usos = await s.e.sql(`SELECT 1 FROM contabilidad.pago_qr_parte WHERE referencia LIKE '%CARRERA%' || $1`, [
      ronda,
    ]);
    expect(usos.length).toBeLessThanOrEqual(1);
  });

  it.each(rondas)('las horas de un paquete: pasarlas a favor, reservarlas y anular el paquete (%i)', async (ronda) => {
    const alumno = s.alumnos[3] ?? s.b;
    const paquete = await s.vender(alumno, { minutos: 90, precio: '90.00', efectivo: '90.00', es_otra: true });
    const { id, version_fila } = await s.contaOk('horas-a-favor', { id_paquete: paquete.id, motivo });
    const fecha = iso(Date.UTC(2027, 5, 1) + DIA * 7 * ronda);
    const [aprobar, segunda, , anular] = await correr(
      s.conta(`horas-a-favor/${id}/aprobar`, { version_fila }, s.contador2),
      s.conta(`horas-a-favor/${id}/aprobar`, { version_fila }, s.contador2),
      s.e.llamar('post', 'agenda/citas', s.cita({ fecha, alumnos: [alumno] }), { usuario: s.coordinacion }),
      s.conta(`paquetes/${paquete.id}/anular`, { motivo, fuera_de_caja: motivo }, s.contador2),
    );
    expect(ganaron([aprobar, segunda, anular])).toBe(1);
  });

  it.each(rondas)('una clase declara el saldo mientras se anula su cobro (%i)', async (ronda) => {
    const alumno = s.alumnos[2];
    const { id } = await s.cobrarOk(anticipo('105.00', alumno));
    expect((await s.revisar(id)).status).toBe(200);
    let codigos: string[] = [];
    const opciones = { fecha: iso(Date.UTC(2027, 4, 3) + DIA * ronda), ...HORAS[0], tutor: 'beto' as const };
    await s.dictar([{ id: alumno, saldo_a_favor: '105.00' }], {
      ...opciones,
      soloCerrar: async (cerrar) =>
        (codigos = await correr(cerrar(), s.conta(`cobros/${id}/anular`, { motivo, fuera_de_caja: motivo }))),
    });
    expect([
      ['ok', 'SALDO_YA_DECLARADO'],
      ['SALDO_A_FAVOR_INSUFICIENTE', 'ok'],
    ]).toContainEqual(codigos);
  });

  it.each(rondas)('dos productos en orden cruzado y el mismo QR (%i)', async (ronda) => {
    const vender = (bienes: string[], referencia_qr: string, quien = s.cajero) =>
      s.cobrar(
        {
          renglones: bienes.map((id_bien) => ({ tipo: 'PRODUCTO', id_bien, cantidad: '2' })),
          ...{ qr: '48.00', referencia_qr, qr_total: '60.00' },
        },
        quien,
      );
    const [a, b] = [await s.producto(3), await s.producto(3)];
    const mismos = await correr(vender([a, b], `A${ronda}`), vender([b, a], `B${ronda}`, s.cajero2));
    expect(mismos.sort()).toEqual(['STOCK_INSUFICIENTE', 'ok']);
    const [c, d] = [await s.producto(9), await s.producto(9)];
    expect(ganaron(await correr(vender([c, d], `C${ronda}`), vender([d, c], `C${ronda}`, s.cajero2)))).toBe(1);
  });

  it.each(rondas)(
    'el anticipo de una clase, un paquete y su cierre; después sus checks y anularlos (%i)',
    async (i) => {
      let dia = Date.UTC(2027, 5, 1) + DIA * i;
      if (new Date(dia).getUTCDay() === 0) dia += DIA * RONDAS;
      const fecha = iso(dia);
      await s.reloj(`${fecha}T08:00:00`);
      const { id_cita } = await s.crear({ fecha, hora_inicio: '10:00', hora_fin: '11:30', alumnos: [s.b] });
      const { clases } = await s.verCaja(`cobrar/alumnos/${s.b}`);
      const { por_pagar } = clases.find((clase: Fila) => clase.id_cita === String(id_cita));
      const paquete = await s.paquete(1, 60);
      const como = () => ({ usuario: s.ana, clave: clave() });
      await s.reloj(`${fecha}T10:00:00`);
      await s.e.ok('post', `tutor/citas/${id_cita}/iniciar`, { version: 1 }, como());
      await s.reloj(`${fecha}T11:30:00`);
      const importe = Number(por_pagar) ? por_pagar : '105.00';
      const deClase = {
        ...{ id_estudiante: s.b, renglones: [{ tipo: 'CLASE', id_cita, importe }], efectivo: importe, es_otra: true },
      };
      const dePaquete = {
        ...{
          id_estudiante: s.b,
          renglones: [{ tipo: 'PAQUETE', id_paquete: paquete }],
          efectivo: '60.00',
          es_otra: true,
        },
      };
      const cierre = { version: 2, alumnos: [{ id: s.b, falta: false, debe: '105.00' }] };
      const antes = await s.e.sql(`SELECT COALESCE(MAX(id_cobro), 0)::text AS id FROM contabilidad.cobro_caja`);
      const codigos = await correr(
        s.cobrar(deClase),
        s.cobrar(deClase, s.cajero2),
        s.cobrar(dePaquete),
        s.e.llamar('post', `tutor/citas/${id_cita}/cerrar`, cierre, como()),
      );
      expect(ganaron(codigos.slice(0, 2))).toBeLessThanOrEqual(1);
      expect(codigos[3]).toBe('ok');
      const cobros = await s.e.sql(`SELECT id_cobro::text AS id FROM contabilidad.cobro_caja WHERE id_cobro > $1`, [
        antes[0].id,
      ]);
      const clase = await s.declaracion(id_cita);
      const [confirmada] = await correr(
        s.confirmar(clase),
        ...cobros.map(({ id }) => s.revisar(id)),
        ...cobros.map(({ id }) => s.conta(`cobros/${id}/anular`, { motivo, fuera_de_caja: motivo }, s.contador2)),
      );
      // Si llegó antes que el check de lo que ya pagó, espera a que lo tenga.
      expect(['ok', 'COBRO_POR_REVISAR']).toContain(confirmada);
      if (confirmada !== 'ok') {
        await correr(...cobros.map(({ id }) => s.revisar(id)));
        expect(await correr(s.confirmar(await s.leer(`declaraciones/${clase.id}`)))).toEqual(['ok']);
      }
      expect((await s.leer(`declaraciones/${clase.id}`)).estado).toBe('CONFIRMADA');
    },
  );

  it.each(rondas)('lo que nadie confirmó: dos cajas, el check, la anulación y la confirmación (%i)', async (i) => {
    const dia = Date.UTC(2027, 6, 5) + DIA * 7 * i;
    const clase = await s.dictar([{ id: s.a, debe: '105.00' }], { fecha: iso(dia), ...HORAS[0] });
    const pago = (importe: string) => ({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'POR_CONFIRMAR', id_declaracion: clase.id, importe }] },
      ...{ efectivo: importe, es_otra: true },
    });
    const cobro = await s.cobrarOk(pago('40.00'));
    await correr(
      s.cobrar(pago('65.00')),
      s.cobrar(pago('65.00'), s.cajero2),
      s.revisar(cobro.id),
      s.conta(`cobros/${cobro.id}/anular`, { motivo, fuera_de_caja: motivo }, s.contador2),
      s.confirmar(clase),
    );
    const suyos = `SELECT c.id_cobro::text AS id FROM contabilidad.cobro_caja c JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version)
                    WHERE r.id_declaracion = $1 AND c.estado = 'POR_REVISAR'`;
    await correr(...(await s.e.sql(suyos, [clase.id])).map(({ id }) => s.revisar(id)));
    const ahora = await s.leer(`declaraciones/${clase.id}`);
    if (ahora.estado !== 'CONFIRMADA') expect(await correr(s.confirmar(ahora))).toEqual(['ok']);
  });

  it.each(rondas)('una clase por cobrar que cambia, se revisa y se cancela a la vez (%i)', async (ronda) => {
    const fecha = iso(Date.UTC(2027, 4, 3) + DIA * 7 * ronda);
    await s.reloj(`${fecha}T08:00:00`);
    const { id_cita } = await s.crear({ fecha });
    const deClase = (importe: string) => ({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'CLASE', id_cita, importe }], efectivo: importe, es_otra: true },
    });
    const coordina = () => ({ usuario: s.coordinacion, clave: clave() });
    const cambios = [{ id_tutor: s.tutorBeto }, { hora_fin: '16:00' }, { alumnos: [s.b] }][ronda % 3];
    const cobros = await correr(s.cobrar(deClase('105.00')), s.cobrar(deClase('105.00'), s.cajero2));
    expect(ganaron(cobros)).toBe(1);
    const [cobro] = await s.e.sql(
      `SELECT id_cobro::text AS id FROM contabilidad.cobro_caja ORDER BY id_cobro DESC LIMIT 1`,
    );
    await correr(
      s.revisar(cobro.id),
      s.e.llamar('patch', `agenda/citas/${id_cita}`, { version: 1, cambios }, coordina()),
      s.e.llamar('post', `agenda/citas/${id_cita}/cancelar`, { version: 1, motivo: 'AVISO_ALUMNO' }, coordina()),
      s.cobrar(deClase('20.00')),
    );
  });

  it.each(rondas)('una clase que vuelve mientras dos se llevan su anticipo (%i)', async (ronda) => {
    const alumno = s.alumnos[2];
    const fecha = iso(Date.UTC(2027, 4, 4) + DIA * 7 * ronda);
    await s.reloj(`${fecha}T08:00:00`);
    const { id_cita } = await s.crear({ fecha, alumnos: [alumno] });
    const renglones = [{ tipo: 'CLASE', id_cita, importe: '105.00' }];
    const { id } = await s.cobrarOk({ id_estudiante: alumno, renglones, efectivo: '105.00', es_otra: true });
    expect((await s.revisar(id)).status).toBe(200);
    const coordina = () => ({ usuario: s.coordinacion, clave: clave() });
    const cuerpo = { version: 1, motivo: 'AVISO_ALUMNO' };
    const { operacion } = await s.e.ok('post', `agenda/citas/${id_cita}/cancelar`, cuerpo, coordina());
    const devolver = { importe: '60.00', motivo, es_otra: true, fuera_de_caja: 'Lo entregó dirección' };
    const [vuelve, ...gastan] = await correr(
      s.e.llamar('post', `agenda/operaciones/${operacion.id}/deshacer`, undefined, coordina()),
      s.conta(`deudas/${alumno}/devoluciones`, devolver),
      s.conta(`deudas/${alumno}/devoluciones`, devolver, s.contador2),
    );
    expect(vuelve).toBe('ok');
    const { clases } = await s.verCaja(`cobrar/alumnos/${alumno}`);
    const suya = clases.find((clase: Fila) => clase.id_cita === id_cita);
    expect([ganaron(gastan) <= 1, suya.pagado]).toEqual([true, ganaron(gastan) ? '45.00' : '105.00']);
    expect((await s.conta(`cobros/${id}/anular`, { motivo, fuera_de_caja: motivo }, s.contador2)).status).toBe(
      ganaron(gastan) ? 409 : 200,
    );
  });

  it.each([0, 1, 2])('cerrar el mes mientras se cobra y se revisa en él (%i)', async (i) => {
    const [mes, siguiente] = [7 + i, 8 + i].map((n) => `2027-${String(n).padStart(2, '0')}`);
    await s.reloj(`${mes}-05T10:00:00`);
    const { id } = await s.cobrarOk(anticipo('10.00', s.b));
    await s.reloj(`${siguiente}-02T10:00:00`);
    const cierre = cerrarMes(s, `${mes}-01`).then(
      () => true,
      () => false,
    );
    const [, hoy, atrasado] = await correr(
      s.revisar(id),
      s.cobrar(anticipo('11.00', s.b)),
      s.cobrar({ ...anticipo('12.00', s.b), fecha: `${mes}-06` }, s.contador2),
    );
    expect(hoy).toBe('ok');
    // Con el mes ya cerrado, en él no se cobra más.
    const tarde = { ...anticipo('13.00', s.b), fecha: `${mes}-07` };
    if (await cierre) expect((await s.cobrar(tarde, s.contador2)).body.error.code).toBe('PERIODO_CERRADO');
    else expect(atrasado).toBe('ok');
  });
});
