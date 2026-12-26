import { cuentaPorCodigo, unico } from '../../etapa1/datos';
import { crearEntorno, Entorno } from '../../etapa1/entorno';
import { crearUsuario } from '../../etapa2/personas';
import { BANCO, CONC, nombreDeBanco } from './comun';

jest.setTimeout(300000);

const ROLES = [
  'DIRECCION',
  'ADMINISTRACION',
  'CONTADOR',
  'AUDITOR_LECTURA',
  'CAJERO',
  'TUTOR_DOCENTE',
  'COORDINADOR_ACADEMICO',
];
let e: Entorno;
let cuenta: string;
const usuarios: Record<string, number> = {};

beforeAll(async () => {
  e = await crearEntorno('conciliacion_permisos', { permisosReales: true });
  for (const rol of ROLES) usuarios[rol] = await crearUsuario(e, [rol]);
  const cuerpo = { nombre: nombreDeBanco(), cuentas: [String(await cuentaPorCodigo(e, BANCO))] };
  cuenta = (await e.ok('post', `${CONC}/cuentas`, cuerpo, { usuario: usuarios.CONTADOR })).id;
});
afterAll(() => e?.cerrar());

const LEEN = ['DIRECCION', 'CONTADOR', 'AUDITOR_LECTURA'];
const CONCILIA = ['CONTADOR'];
/** Con el cuerpo vacío, quien tiene permiso recibe un error de datos; quien no, un 403. */
it.each([
  ['get', 'cuentas', LEEN],
  ['get', 'cuentas-contables', LEEN],
  ['get', 'cuentas/:id/partidas-iniciales', LEEN],
  ['get', 'cuentas/:id/extractos', LEEN],
  ['get', 'cuentas/:id/propuestas', LEEN],
  ['get', 'cuentas/:id/emparejamientos', LEEN],
  ['get', 'cuentas/:id/avisos', LEEN],
  ['get', 'cuentas/:id/meses', LEEN],
  ['get', 'cuentas/:id/resumen?mes=2026-01', LEEN],
  ['get', 'reglas', LEEN],
  ['post', 'cuentas', CONCILIA],
  ['put', 'cuentas/:id', CONCILIA],
  ['put', 'cuentas/:id/partidas-iniciales', CONCILIA],
  ['post', 'cuentas/:id/extractos/previa', CONCILIA],
  ['post', 'cuentas/:id/extractos', CONCILIA],
  ['post', 'extractos/1/anular', CONCILIA],
  ['post', 'cuentas/:id/confirmar-seguros', CONCILIA],
  ['post', 'cuentas/:id/emparejamientos', CONCILIA],
  ['post', 'emparejamientos/1/deshacer', CONCILIA],
  ['post', 'emparejamientos/1/deshacer-lote', CONCILIA],
  ['post', 'cuentas/:id/asientos', CONCILIA],
  ['post', 'cuentas/:id/avisos/visto', CONCILIA],
  ['put', 'reglas/1', CONCILIA],
  ['post', 'reglas/1/eliminar', CONCILIA],
  ['post', 'cuentas/:id/cerrar', CONCILIA],
  ['post', 'cierres/1/reabrir', ['DIRECCION']],
] as const)('%s %s', async (metodo, ruta, esperados) => {
  const pueden = [];
  for (const rol of ROLES) {
    const envio = { usuario: usuarios[rol], clave: unico('permiso') };
    const { status } = await e.llamar(
      metodo,
      `${CONC}/${ruta.replace(':id', cuenta)}`,
      metodo === 'get' ? undefined : {},
      envio,
    );
    if (status !== 403) pueden.push(rol);
    expect([rol, status < 500]).toEqual([rol, true]);
  }
  expect(pueden).toEqual(esperados);
});

it('sin sesión no se ve nada', async () => {
  expect((await e.llamar('get', `${CONC}/cuentas`, undefined, { usuario: null })).status).toBe(401);
});
