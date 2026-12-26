import { ErrorNegocio } from '../../src/common/errors/error-negocio';
import { HechoAgenda, UnionCobro } from '../../src/modules/agenda/union-cobro';
import { clave, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(120000);

describe('Unión con la declaración de cobro (etapa 4)', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('union_cobro');
  });
  afterAll(() => s?.e.cerrar());
  afterEach(() => jest.restoreAllMocks());

  it('cierre y declaración se guardan juntos, o ninguno', async () => {
    const union = s.e.app.get(UnionCobro, { strict: false });
    const hechos: HechoAgenda[] = [];
    const registrar = union.registrar.bind(union);
    let modo: 'FALLA' | 'NO_DECLARA' | 'BIEN' = 'FALLA';
    jest.spyOn(union, 'registrar').mockImplementation(async (manager, hecho) => {
      hechos.push(hecho);
      if (modo === 'NO_DECLARA') return;
      await registrar(manager, hecho);
      if (modo === 'FALLA') throw new ErrorNegocio(422, 'No cuadra.', { code: 'NO_CUADRA' });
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
          `SELECT c.estado, k.estado_operativo AS clase, 
                  (SELECT COUNT(*)::int FROM contabilidad.declaracion_cobro d WHERE d.id_cita = c.id_cita) AS declaraciones
             FROM servicios_educativos.cita c JOIN servicios_educativos.clase_por_hora k USING (id_clase) WHERE c.id_cita = $1`,
          [cita.id_cita],
        )
      )[0];

    const rechazo = await cerrar();
    expect([rechazo.status, rechazo.body.error.code]).toEqual([422, 'NO_CUADRA']);
    const abierta = { estado: 'EN_CURSO', clase: 'ABIERTA', declaraciones: 0 };
    expect(await guardado()).toEqual(abierta);
    // Desde la etapa 4, la base tampoco deja una clase cerrada sin su declaración.
    modo = 'NO_DECLARA';
    expect((await cerrar()).status).toBe(409);
    expect(await guardado()).toEqual(abierta);
    modo = 'BIEN';
    expect((await cerrar()).status).toBe(200);
    expect(await guardado()).toEqual({ estado: 'POR_CONFIRMAR', clase: 'CERRADA', declaraciones: 1 });
    expect(hechos[2]).toMatchObject({ origen: 'CLASE', idCita: cita.id_cita, motivoEnLugar: null });
    expect(hechos[2].alumnos?.[0]).toMatchObject({ id: s.alumnos[0], efectivo: '105.00' });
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
