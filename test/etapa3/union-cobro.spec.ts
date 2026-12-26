import { ErrorNegocio } from '../../src/common/errors/error-negocio';
import { HechoAgenda, UnionCobro } from '../../src/modules/agenda/union-cobro';
import { clave, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(120000);

describe('Unión con la declaración de cobro (etapa 4)', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('union_cobro');
    await s.e.sql(`CREATE TABLE public.declaracion_de_prueba (id_cita bigint, origen text)`);
  });
  afterAll(() => s?.e.cerrar());
  afterEach(() => jest.restoreAllMocks());

  it('cierre y declaración se guardan juntos, o ninguno', async () => {
    const union = s.e.app.get(UnionCobro, { strict: false });
    const hechos: HechoAgenda[] = [];
    let falla = true;
    jest.spyOn(union, 'registrar').mockImplementation(async (manager, hecho) => {
      hechos.push(hecho);
      await manager.query(`INSERT INTO public.declaracion_de_prueba VALUES ($1, $2)`, [hecho.idCita, hecho.origen]);
      if (falla) throw new ErrorNegocio(422, 'No cuadra.', { code: 'NO_CUADRA' });
    });
    await s.reloj(`${LUNES}T08:00:00`);
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    const tutor = () => ({ usuario: s.ana, clave: clave() });
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, tutor());
    await s.reloj(`${LUNES}T16:30:00`);
    const cerrar = () =>
      s.e.llamar('post', `tutor/citas/${cita.id_cita}/cerrar`, { version: 2, alumnos: [pago(s.alumnos[0])] }, tutor());
    const guardado = async () =>
      (
        await s.e.sql(
          `SELECT c.estado, k.estado_operativo AS clase, (SELECT COUNT(*)::int FROM public.declaracion_de_prueba) AS declaraciones
             FROM servicios_educativos.cita c JOIN servicios_educativos.clase_por_hora k USING (id_clase) WHERE c.id_cita = $1`,
          [cita.id_cita],
        )
      )[0];

    const rechazo = await cerrar();
    expect([rechazo.status, rechazo.body.error.code]).toEqual([422, 'NO_CUADRA']);
    expect(await guardado()).toEqual({ estado: 'EN_CURSO', clase: 'ABIERTA', declaraciones: 0 });
    falla = false;
    expect((await cerrar()).status).toBe(200);
    expect(await guardado()).toEqual({ estado: 'POR_CONFIRMAR', clase: 'CERRADA', declaraciones: 1 });
    expect(hechos[1]).toMatchObject({ origen: 'CLASE', idCita: cita.id_cita, motivoEnLugar: null });
    expect(hechos[1].alumnos?.[0]).toMatchObject({ id: s.alumnos[0], efectivo: '105.00' });
  });

  it('una falta y una cancelación tardía avisan su cargo, y deshacer lo retira', async () => {
    const union = s.e.app.get(UnionCobro, { strict: false });
    const registrar = jest.spyOn(union, 'registrar');
    const retirar = jest.spyOn(union, 'retirar');
    await s.reloj(`${LUNES}T08:00:00`);
    const [tardia, libre] = [
      await s.crear({ hora_inicio: '18:00', hora_fin: '19:00' }),
      await s.crear({ hora_inicio: '19:00', hora_fin: '20:00' }),
    ];
    const cancelar = (id: string, motivo: string) =>
      s.e.ok('post', `agenda/citas/${id}/cancelar`, { version: 1, motivo }, { usuario: s.coordinacion });
    await cancelar(libre.id_cita, 'ERROR_AGENDA');
    expect(registrar).not.toHaveBeenCalled();
    const hecha = await cancelar(tardia.id_cita, 'AVISO_ALUMNO');
    expect(registrar.mock.calls.map(([, hecho]) => [hecho.origen, hecho.idCita])).toEqual([
      ['CANCELACION_TARDIA', tardia.id_cita],
    ]);
    await s.e.ok('post', `agenda/operaciones/${hecha.operacion.id}/deshacer`, undefined, { usuario: s.coordinacion });
    expect(retirar.mock.calls.flatMap(([, ids]) => ids)).toEqual([tardia.id_cita]);
  });
});
