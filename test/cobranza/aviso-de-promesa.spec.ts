import { GenerarAvisosService } from '../../src/modules/avisos/generar-avisos.service';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Avisos, crearAvisos, otroReloj } from '../avisos/escenario';

jest.setTimeout(300000);

let s: Avisos;
let direccion: number;
let a: string;
beforeEach(async () => {
  s = await crearAvisos('aviso_promesa');
  direccion = await crearUsuario(s.e, ['DIRECCION']);
  a = s.alumnos[0];
});
afterEach(() => s?.e.cerrar());

const cobrar = async (renglon: Fila, pago: Fila) => {
  const cuerpo = { id_estudiante: a, renglones: [renglon], ...pago };
  const { id, version_fila } = await s.e.ok('post', 'caja/cobros', cuerpo, { usuario: s.contador2, clave: clave() });
  await s.contaOk(`cobros/${id}/revisar`, { version_fila });
};
const prometer = async (promesa_fecha: string, importe = '100.00') =>
  s.contaOk(`deudas/${a}/gestiones`, {
    ...{ medio: 'LLAMADA', resultado: 'PROMETIO', promesa_fecha, promesa_importe: importe },
  });
const deuda = () =>
  cobrar({ tipo: 'CARGO', clase: 'ANTERIOR', concepto: 'Clases de diciembre', importe: '300.00' }, { debe: '300.00' });
const promesas = async (quien: number) => (await s.bandeja(quien)).data.filter(({ tipo }) => tipo === 'PROMESA_VENCE');

it('el día que vence, una vez a cada quien, aunque dos servidores lo escriban a la vez', async () => {
  await deuda();
  await prometer('2027-03-03');
  await s.a('2027-03-03T15:59:00');
  expect(await promesas(s.contador)).toEqual([]);
  await s.reloj('2027-03-03T16:00:00');
  const generar = s.e.app.get(GenerarAvisosService);
  await Promise.all([generar.generar(), generar.generar(), generar.generar()]);
  await Promise.all([s.vuelta(), otroReloj(s).vuelta()]);
  for (const hora of ['16:01:00', '19:00:00']) await s.a(`2027-03-03T${hora}`);
  for (const quien of [s.contador, s.contador2, direccion]) expect(await promesas(quien)).toHaveLength(1);
  // Coordinación anota, pero no ve las deudas: no podría abrirlo.
  for (const quien of [s.coordinacion, s.ana]) expect(await promesas(quien)).toEqual([]);
  const [aviso] = await promesas(s.contador);
  expect(aviso.enlace).toBe(`/contabilidad/deudas/${a}`);
  const [{ nombres, apellidos }] = await s.e.sql(
    `SELECT nombres, apellidos FROM persona.persona WHERE id_persona = $1`,
    [a],
  );
  for (const dato of [nombres, apellidos, '100', '300']) expect(`${aviso.titulo} ${aviso.texto}`).not.toContain(dato);
  await s.a('2027-03-04T09:00:00');
  expect(await promesas(s.contador)).toHaveLength(1);
  // Prometió otro día: aquel se retira y ese otro día avisa una vez más.
  await prometer('2027-03-05', '50.00');
  await s.vuelta();
  expect(await promesas(s.contador)).toEqual([]);
  await s.a('2027-03-05T16:00:00');
  expect(await promesas(s.contador)).toHaveLength(1);
});

it('si paga antes no sale, si paga después se retira, y respeta lo que cada quien quiere recibir', async () => {
  await deuda();
  await prometer('2027-03-03');
  await s.e.sql(`INSERT INTO servicios_educativos.aviso_preferencia (id_persona, pendientes) VALUES ($1, false)`, [
    direccion,
  ]);
  await s.a('2027-03-03T16:00:00');
  expect([(await promesas(s.contador)).length, (await promesas(direccion)).length]).toEqual([1, 0]);
  const [{ id }] = (await s.leer(`deudas/${a}`)).pendientes;
  await cobrar({ tipo: 'DEUDA', id_partida: id, importe: '100.00' }, { efectivo: '100.00' });
  await s.vuelta();
  expect(await promesas(s.contador)).toEqual([]);
  await prometer('2027-03-04');
  await cobrar({ tipo: 'DEUDA', id_partida: id, importe: '100.00' }, { efectivo: '100.00', es_otra: true });
  await s.a('2027-03-04T16:00:00');
  expect(await promesas(s.contador)).toEqual([]);
});

it('si el servidor estuvo apagado avisa al día siguiente en horas de trabajo, y no después', async () => {
  await deuda();
  await prometer('2027-03-03');
  await s.a('2027-03-04T07:59:00');
  expect(await promesas(s.contador)).toEqual([]);
  await s.a('2027-03-04T08:00:00');
  expect((await promesas(s.contador))[0].texto).toContain('El 03/03 venció');
  await s.e.sql('DELETE FROM servicios_educativos.aviso');
  await s.a('2027-03-05T09:00:00');
  expect(await promesas(s.contador)).toEqual([]);
});
