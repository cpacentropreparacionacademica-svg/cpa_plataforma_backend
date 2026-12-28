import type { Response } from 'supertest';
import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { cerrarMes } from '../etapa4/cobros';
import { fallo, hecho } from '../etapa8/calendario';
import { REGLAS } from '../cobro-unico/reglas';
import { abrirVentanilla, Ventanilla } from '../cobro-unico/ventanilla';

jest.setTimeout(300000);
const LUNES = '2027-03-08';
let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('raros_volver');
  await s.reloj(`${LUNES}T08:00:00`);
});
afterEach(async () => {
  try {
    await enRegla();
  } finally {
    await s.e.cerrar();
  }
});

const enRegla = async () => {
  const mal: Fila = await descuadres(s.e);
  for (const [regla, consulta] of Object.entries(REGLAS)) {
    const filas = await s.e.sql(consulta);
    if (filas.length) mal[regla] = filas;
  }
  expect(mal).toEqual({});
};
const version = async (id: string) =>
  (await s.e.sql(`SELECT version_registro AS v FROM servicios_educativos.cita WHERE id_cita = $1`, [id]))[0].v;
const hacer = async (id: string, accion: string, cuerpo: Fila = {}, usuario = s.coordinacion): Promise<Response> => {
  const puerta = usuario === s.ana ? 'tutor' : 'agenda';
  const ruta = `${puerta}/citas/${id}/${accion}`;
  return s.e.llamar('post', ruta, { version: await version(id), ...cuerpo }, { usuario, clave: clave() });
};
const lugar = { motivo_en_lugar: 'En lugar del tutor' };
const volver = (id: string, cuerpo: Fila = {}, usuario?: number) =>
  hacer(id, 'volver-a-programada', { motivo: 'Se cerró por error', ...cuerpo }, usuario);
const vista = (id: string) => s.e.ok('get', `agenda/citas/${id}`, undefined, { usuario: s.coordinacion });
const cerrada = async (id: string, alumnos: Fila[]) => {
  await s.reloj(`${LUNES}T15:00:00`);
  hecho(await hacer(id, 'iniciar', {}, s.ana));
  await s.reloj(`${LUNES}T16:30:00`);
  return hacer(id, 'cerrar', { alumnos: alumnos.map((alumno) => ({ falta: false, ...alumno })) }, s.ana);
};
const crear = (datos: Fila = {}) => s.crear({ fecha: LUNES, ...datos });
/** Todo lo que guarda la clase, sin lo que cambia con cada escritura ni lo que cuenta que se reabrió. */
const guardado = async (id: string) => {
  const [fila] = await s.e.sql(
    `SELECT to_jsonb(c) - ARRAY['version_registro', 'fecha_modificacion', 'id_usuario_modificacion', 'cambio', 'numero', 'inicio_quitado',
              'reabierta_motivo', 'reabierta_por', 'reabierta_en'] AS cita,
            (SELECT jsonb_agg(to_jsonb(e) - ARRAY['version_registro', 'fecha_modificacion', 'id_usuario_modificacion', 'descuento_en'] ORDER BY e.id_estudiante)
               FROM servicios_educativos.cita_estudiante e WHERE e.id_cita = c.id_cita) AS alumnos,
            (SELECT jsonb_agg(jsonb_build_array(p.id_estudiante, p.minutos, p.reservados, p.usados) ORDER BY p.id_paquete_alumno)
               FROM contabilidad.paquete_alumno p) AS paquetes,
            (SELECT COUNT(*)::int FROM contabilidad.v_pendientes_pago_tutor) AS por_pagar,
            (SELECT COUNT(*)::int FROM contabilidad.declaracion_cobro d WHERE d.id_cita = c.id_cita AND d.estado <> 'RETIRADA') AS declaradas,
            (SELECT COUNT(*)::int FROM contabilidad.pago_qr_parte) AS qr
       FROM servicios_educativos.cita c WHERE c.id_cita = $1`,
    [id],
  );
  return fila;
};
const enCaja = async (alumno: string) => {
  const { clases, saldo_a_favor } = await s.verCaja(`cobrar/alumnos/${alumno}`);
  return { clases: clases.map(({ pagado, por_pagar }: Fila) => [pagado, por_pagar]), libre: saldo_a_favor.disponible };
};

describe('Volver a programada', () => {
  it('con anticipo, paquete, QR, rebaja y deuda: queda como si no se hubiera cerrado', async () => {
    const [a, b, c, d] = s.alumnos;
    await s.vender(b);
    const { id_cita: id } = await crear({ alumnos: [a, b, c, d] });
    const cobro = await s.cobrarOk({
      ...{ id_estudiante: a, renglones: [{ tipo: 'CLASE', id_cita: id, importe: '105.00' }], efectivo: '105.00' },
    });
    hecho(await s.revisar(cobro.id));
    const rebaja = { id_estudiante: c, total_acordado: '95.00', motivo: 'Hermanos', version: await version(id) };
    await s.e.ok('put', `agenda/citas/${id}/descuentos`, rebaja, { usuario: s.coordinacion });
    const antes = { ...(await guardado(id)), caja: await enCaja(a) };
    hecho(
      await cerrada(id, [
        { id: a, saldo_a_favor: '105.00' },
        { id: b, minutos_paquete: 90 },
        // Al cerrar se acordó menos de lo que ya se había rebajado.
        {
          id: c,
          qr: '80.00',
          referencia_qr: '445566',
          total_acordado: '80.00',
          detalle_rebaja: 'Pagó antes',
          motivo_rebaja: 'OTRO',
        },
        { id: d, falta: true, debe: '52.50' },
      ]),
    );
    expect((await vista(id)).acciones).toContain('VOLVER_A_PROGRAMADA');
    const { numero_clase } = await vista(id);
    const queda = hecho(await volver(id));
    expect(queda).toMatchObject({ estado: 'PROGRAMADA', numero_clase, declaracion: null, hora_inicio_real: null });
    expect(queda.reapertura).toMatchObject({ motivo: 'Se cerró por error' });
    expect({ ...(await guardado(id)), caja: await enCaja(a) }).toEqual(antes);
    const historial = await s.e.ok('get', `agenda/citas/${id}/historial`, undefined, { usuario: s.coordinacion });
    expect(historial[historial.length - 1]).toMatchObject({
      ...{ tipo: 'DESHECHA', estado_anterior: 'POR_CONFIRMAR', estado: 'PROGRAMADA', motivo: 'Se cerró por error' },
      datos: { reabierta: true },
    });

    // Otra vez, ahora bien: lo mismo que la primera.
    const reales = { hora_inicio_real: `${LUNES}T15:00`, hora_fin_real: `${LUNES}T16:30` };
    const alumnos = [
      { id: a, falta: false, saldo_a_favor: '105.00' },
      { id: b, falta: false, minutos_paquete: 90 },
      { id: c, falta: false, qr: '95.00', referencia_qr: '445566' },
      { id: d, falta: false, efectivo: '105.00' },
    ];
    expect(queda.acciones).toEqual(expect.arrayContaining(['REGISTRAR', 'EDITAR', 'CANCELAR', 'NADIE_VINO']));
    hecho(await hacer(id, 'registrar-dictada', { ...lugar, ...reales, alumnos }));
    hecho(await s.confirmar(await s.declaracion(id)));
    const pendientes = await s.e.sql(`SELECT importe::text FROM contabilidad.v_pendientes_pago_tutor`);
    expect(pendientes).toEqual([{ importe: '67.50' }]);
  });

  it('observada: se suma el alumno que faltaba y se cierra otra vez', async () => {
    const { id_cita: id } = await crear();
    hecho(await cerrada(id, [{ id: s.a, efectivo: '105.00' }]));
    const { id: declaracion, version_fila } = await s.declaracion(id);
    hecho(await s.conta(`declaraciones/${declaracion}/observar`, { version_fila, motivo: 'Eran dos alumnos' }));
    hecho(await volver(id));
    const cambio = { version: await version(id), cambios: { alumnos: [s.a, s.b] } };
    hecho(await s.e.llamar('patch', `agenda/citas/${id}`, cambio, { usuario: s.coordinacion, clave: clave() }));
    const alumnos = [s.a, s.b].map((uno) => ({ id: uno, falta: false, efectivo: '105.00' }));
    const reales = { hora_inicio_real: `${LUNES}T15:00`, hora_fin_real: `${LUNES}T16:30` };
    hecho(await hacer(id, 'registrar-dictada', { ...lugar, ...reales, alumnos }));
    const nueva = await s.declaracion(id);
    expect(nueva.id).not.toBe(declaracion);
    hecho(await s.confirmar(nueva));
  });

  it('«nadie vino», pero sí llegó: no queda cargo ni pago, y se puede dictar', async () => {
    const { id_cita: id } = await crear();
    const antes = await guardado(id);
    await s.reloj(`${LUNES}T15:20:00`);
    hecho(await hacer(id, 'nadie-vino', lugar));
    hecho(await volver(id, { motivo: 'Llegó tarde' }));
    expect(await guardado(id)).toEqual(antes);
    // Su hora no terminó: el tutor la inicia o la reanuda el reloj.
    hecho(await hacer(id, 'iniciar', {}, s.ana));
    await s.reloj(`${LUNES}T16:30:00`);
    hecho(await hacer(id, 'cerrar', { alumnos: [{ id: s.a, falta: false, efectivo: '105.00' }] }, s.ana));
  });

  it('cerrada antes de tiempo, se reanuda desde que había empezado; o se cancela sin cargo', async () => {
    const { id_cita: id } = await crear();
    await s.reloj(`${LUNES}T15:10:00`);
    hecho(await hacer(id, 'iniciar', {}, s.ana));
    await s.reloj(`${LUNES}T15:30:00`);
    hecho(await hacer(id, 'cerrar', { alumnos: [{ id: s.a, falta: false, efectivo: '105.00' }] }, s.ana));
    hecho(await volver(id));
    expect(hecho(await hacer(id, 'iniciar', {}, s.ana)).hora_inicio_real).toBe(`${LUNES}T15:10:00`);
    await s.reloj(`${LUNES}T16:30:00`);
    hecho(await hacer(id, 'cerrar', { alumnos: [{ id: s.a, falta: false, efectivo: '105.00' }] }, s.ana));
    hecho(await volver(id, { motivo: 'Era otra clase' }));
    hecho(await hacer(id, 'cancelar', { motivo: 'ERROR_AGENDA' }));
    expect((await guardado(id)).por_pagar).toBe(0);
  });

  it('una rebaja que administración ya aprobó no vuelve a pedirse', async () => {
    const { id_cita: id } = await crear();
    const rebaja = { id_estudiante: s.a, total_acordado: '60.00', motivo: 'Hermanos', version: await version(id) };
    await s.e.ok('put', `agenda/citas/${id}/descuentos`, rebaja, { usuario: s.coordinacion });
    hecho(await cerrada(id, [{ id: s.a, efectivo: '60.00' }]));
    const cuerpo = { version: await version(id), id_estudiante: s.a, aprobar: true };
    const administra = { usuario: s.direccion, clave: clave() };
    hecho(await s.e.llamar('post', `agenda/citas/${id}/rebajas/resolver`, cuerpo, administra));
    hecho(await volver(id));
    expect((await vista(id)).alumnos[0].descuento).toMatchObject({ monto: '45.00', por_autorizar: '0.00' });
  });

  describe('No se puede', () => {
    const lista = async () => {
      const { id_cita: id } = await crear();
      hecho(await cerrada(id, [{ id: s.a, efectivo: '105.00' }]));
      return id;
    };

    it('ya confirmada, sin motivo, siendo el tutor, sin cerrar o con otra versión', async () => {
      const id = await lista();
      expect(fallo(await volver(id, { motivo: '' }))).toEqual([400, 'DATO_OBLIGATORIO', 'motivo']);
      expect(fallo(await volver(id, { version: 1 }))[1]).toBe('VERSION_DESACTUALIZADA');
      expect((await vista(id)).acciones).toContain('VOLVER_A_PROGRAMADA');
      const suya = await s.e.ok('get', `tutor/citas/${id}`, undefined, { usuario: s.ana });
      expect(suya.acciones).not.toContain('VOLVER_A_PROGRAMADA');
      const cuerpo = { version: await version(id), motivo: 'Me equivoqué' };
      const tutor = { usuario: s.ana, clave: clave() };
      expect((await s.e.llamar('post', `agenda/citas/${id}/volver-a-programada`, cuerpo, tutor)).status).toBe(403);
      hecho(await s.confirmar(await s.declaracion(id)));
      expect(fallo(await volver(id))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
      const { id_cita: otra } = await crear({ hora_inicio: '18:00', hora_fin: '19:00' });
      expect(fallo(await volver(otra))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
    });

    it('con el mes cerrado, ni con la clase en una liquidación aunque su asiento se devolviera', async () => {
      const id = await lista();
      hecho(await s.confirmar(await s.declaracion(id)));
      hecho(await s.conta('liquidaciones', { id_tutor: s.tutorAna, desde: LUNES, hasta: LUNES }));
      await s.e.sql(`UPDATE servicios_educativos.cita SET estado = 'POR_CONFIRMAR' WHERE id_cita = $1`, [id]);
      expect(fallo(await volver(id))).toEqual([409, 'CLASE_LIQUIDADA']);
      await s.e.sql(`UPDATE servicios_educativos.cita SET estado = 'CONFIRMADA' WHERE id_cita = $1`, [id]);
      const { id_cita: otra } = await crear({ hora_inicio: '17:00', hora_fin: '18:00' });
      await s.reloj(`${LUNES}T17:30:00`);
      hecho(await hacer(otra, 'nadie-vino', lugar));
      await s.reloj('2027-04-02T08:00:00');
      await cerrarMes(s, '2027-03-01');
      expect((await volver(otra)).status).toBeGreaterThanOrEqual(409);
      expect((await vista(otra)).estado).toBe('NO_ASISTIO');
    });

    it('dos personas a la vez: gana una y no se duplica nada', async () => {
      const id = await lista();
      const v = await version(id);
      const { id: declaracion, version_fila } = await s.declaracion(id);
      const respuestas = await Promise.all([
        volver(id, { version: v }),
        volver(id, { version: v }),
        s.conta(`declaraciones/${declaracion}/confirmar`, {
          version_fila,
          efectivo_recibido: '105.00',
          qr_recibido: '0.00',
        }),
      ]);
      expect(respuestas.filter(({ status }) => status === 200)).toHaveLength(1);
      expect(respuestas.every(({ status }) => status < 500)).toBe(true);
    });
  });
});
