import { unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { fijarHoy, GESTIONES } from './comun';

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
let gestion: Fila;
const usuarios: Record<string, number> = {};

beforeAll(async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('gestion_permisos', { permisosReales: true });
  for (const rol of ROLES) usuarios[rol] = await crearUsuario(e, [rol]);
  const fechas = { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' };
  gestion = await e.ok('post', GESTIONES, fechas, { usuario: usuarios.CONTADOR });
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

/** Con el cuerpo vacío, quien tiene permiso recibe un error de datos; quien no, un 403. */
const quienesPueden = async (metodo: 'get' | 'post' | 'put', ruta: string) => {
  const pueden = [];
  for (const rol of ROLES) {
    const cuerpo = metodo === 'get' ? undefined : {};
    const { status } = await e.llamar(metodo, ruta, cuerpo, { usuario: usuarios[rol], clave: unico('permiso') });
    if (status !== 403) pueden.push(rol);
    expect([rol, status < 500]).toEqual([rol, true]);
  }
  return pueden;
};

const LEEN = ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA'];
it.each([
  ['get', '', LEEN],
  ['get', '/sugerida', LEEN],
  ['get', '/:id', LEEN],
  ['get', '/:id/apertura', LEEN],
  ['get', '/:id/apertura/exportar', LEEN],
  ['get', '/:id/ajustes', LEEN],
  ['get', '/:id/control', LEEN],
  ['get', '/:id/previa', LEEN],
  ['get', '/:id/cierres', LEEN],
  ['get', '/:id/balance-cierre', LEEN],
  ['get', '/:id/balance-cierre/exportar', LEEN],
  ['post', '', ['CONTADOR']],
  ['put', '/:id', ['CONTADOR']],
  ['put', '/:id/apertura', ['CONTADOR']],
  ['post', '/:id/ajustes', ['CONTADOR']],
  ['post', '/:id/control/IMPUESTOS', ['CONTADOR']],
  ['post', '/:id/cerrar', ['CONTADOR']],
  ['post', '/:id/reabrir', ['DIRECCION']],
] as const)('%s %s: %s', async (metodo, ruta, esperados) => {
  expect(await quienesPueden(metodo, `${GESTIONES}${ruta.replace(':id', gestion.id)}`)).toEqual(esperados);
});

it('reabrir no se concede por fuera del rol de dirección', async () => {
  await e.sql(
    `INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
     SELECT $1, id_permiso, true FROM seguridad.permiso WHERE codigo = 'CONTABILIDAD.GESTION.REABRIR'`,
    [usuarios.CONTADOR],
  );
  const respuesta = await e.llamar(
    'post',
    `${GESTIONES}/${gestion.id}/reabrir`,
    { motivo: 'Prueba' },
    {
      usuario: usuarios.CONTADOR,
      clave: unico('reabrir'),
    },
  );
  expect(respuesta.status).toBe(403);
});

it('un registro que no existe o mal escrito responde con claridad', async () => {
  for (const [id, estado] of [
    ['999', 404],
    ['abc', 400],
    ['-1', 400],
  ] as const) {
    const respuesta = await e.llamar('get', `${GESTIONES}/${id}/previa`, undefined, { usuario: usuarios.CONTADOR });
    expect([id, respuesta.status]).toEqual([id, estado]);
  }
});
