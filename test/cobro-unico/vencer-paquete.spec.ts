import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const [ULTIMO_DIA, DESPUES] = ['2027-03-09', '2027-03-10'];
let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_vencer');
});
afterEach(async () => {
  await s.cuadra().finally(() => s.e.cerrar());
});

const vencer = (id: string) => s.conta('paquetes/vencer', { paquetes: [id] });
const vender = () => s.vender(s.a, { minutos: 90, precio: '90.00', efectivo: '90.00', vence: ULTIMO_DIA });
const ana = () => ({ usuario: s.ana, clave: clave() });
const horario = { hora_inicio: '20:00', hora_fin: '21:30' };

it('no vence mientras falte cerrar una clase dada dentro del plazo, y dice cuál es', async () => {
  const paquete = await vender();
  const { id_cita } = await s.crear({ fecha: ULTIMO_DIA, ...horario });
  await s.reloj(`${ULTIMO_DIA}T20:00:00`);
  await s.e.ok('post', `tutor/citas/${id_cita}/iniciar`, { version: 1 }, ana());
  await s.reloj(`${DESPUES}T08:00:00`);
  const pide = await vencer(paquete.id);
  expect(error(pide)).toEqual([409, 'CLASE_SIN_CERRAR']);
  expect(pide.body.message).toContain(paquete.numero);
  expect(pide.body.message).not.toContain('Fila');
  expect(pide.body.error.clases).toEqual([
    { id_cita, fecha: ULTIMO_DIA, hora: '20:00', tutor: expect.stringMatching(/\w/) },
  ]);
  // Coordinación la cierra tarde y el alumno usa las horas que tenía.
  const cierre: Fila = {
    ...{
      version: 2,
      hora_fin_real: `${ULTIMO_DIA}T21:30:00`,
      motivo_correccion: 'Se olvidó',
      motivo_en_lugar: 'Se olvidó',
    },
    alumnos: [{ id: s.a, falta: false, minutos_paquete: 90 }],
  };
  await s.e.ok('post', `agenda/citas/${id_cita}/cerrar`, cierre, { usuario: s.coordinacion, clave: clave() });
  expect((await s.confirmar(await s.declaracion(id_cita))).status).toBe(200);
  expect(error(await vencer(paquete.id))).toEqual([409, 'PAQUETE_SIN_VENCER']);
  expect(await s.leer(`paquetes/${paquete.id}`)).toMatchObject({ usados: 90, vencidos: 0 });
});

it('una clase cancelada, de otro alumno o fuera del plazo no lo detiene', async () => {
  const paquete = await vender();
  const { id_cita } = await s.crear({ fecha: ULTIMO_DIA, ...horario });
  await s.crear({ fecha: DESPUES, ...horario });
  await s.crear({ fecha: ULTIMO_DIA, hora_inicio: '15:00', hora_fin: '16:30', alumnos: [s.b] });
  const cuerpo = { version: 1, motivo: 'AVISO_ALUMNO' };
  await s.e.ok('post', `agenda/citas/${id_cita}/cancelar`, cuerpo, { usuario: s.coordinacion, clave: clave() });
  await s.reloj(`${DESPUES}T08:00:00`);
  expect((await vencer(paquete.id)).status).toBeLessThan(300);
  expect(await s.leer(`paquetes/${paquete.id}`)).toMatchObject({ vencidos: 90 });
});
