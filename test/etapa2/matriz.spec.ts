import { AppModule } from '../../src/app.module';
import { PERMISOS } from '../../src/common/permisos/permisos.catalogo';
import { ROLES } from '../../src/common/permisos/roles.catalogo';
import { crearEntorno, Entorno } from '../etapa1/entorno';
import { Ruta, rutasDe } from '../support/rutas';
import { crearFichaTutor, crearUsuario } from './personas';

jest.setTimeout(900000);

let e: Entorno;
const usuarios: Record<string, number> = {};
const rutas = rutasDe(AppModule);

/** Rutas que cualquier persona con sesión puede usar. Agregar una aquí es una decisión. */
const SOLO_SESION = [
  'delete onboarding/tutoriales/progreso',
  'delete onboarding/tutoriales/progreso/:tutorialId',
  'get auth/privateAuth/equipos',
  'get auth/privateAuth/me',
  'get auth/privateAuth/menu',
  'get avisos',
  'get avisos/llave',
  'get avisos/preferencias',
  'get catalogos/opciones',
  'get onboarding/tutoriales/progreso',
  'post auth/privateAuth/change-password',
  'post auth/privateAuth/equipos',
  'post auth/privateAuth/equipos/:id/quitar',
  'post auth/privateAuth/equipos/llave',
  'post auth/privateAuth/equipos/llave/opciones',
  'post auth/privateAuth/equipos/llave/renovar',
  'post auth/privateAuth/logout',
  'post auth/privateAuth/me',
  'post auth/privateAuth/refresh-session',
  'post auth/privateAuth/refreshSession',
  'post avisos/dispositivos',
  'post avisos/dispositivos/quitar',
  'post avisos/leer',
  'post avisos/prueba',
  'put avisos/preferencias',
  'put onboarding/tutoriales/progreso/:tutorialId',
];

beforeAll(async () => {
  e = await crearEntorno('matriz', { permisosReales: true, sinEscribir: true });
  for (const rol of ['SIN_ROL', ...ROLES.map(({ codigo }) => codigo)]) {
    usuarios[rol] = await crearUsuario(e, [rol]);
    // Con ficha para todos: aquí se mide el permiso, no la vinculación.
    await crearFichaTutor(e, usuarios[rol]);
  }
});
afterAll(() => e?.cerrar());

const nombre = ({ metodo, ruta }: Ruta) => `${metodo} ${ruta}`;

/** ¿El guard de permisos dejó pasar? Un 403 de una regla posterior no cuenta como rechazo. */
async function pasa(ruta: Ruta, usuario: number): Promise<boolean> {
  const url = ruta.ruta.replace(/:\w+/g, '999999999');
  const metodo = ruta.metodo as 'get';
  const { status, body } = await e.llamar(metodo, url, metodo === 'get' ? undefined : {}, { usuario });
  if (status >= 500) throw new Error(`${nombre(ruta)} respondió ${status}: ${JSON.stringify(body)}`);
  return !(status === 403 && /^No tienes permiso para (ejecutar|usar)/.test(body.message));
}

it('toda ruta está clasificada', () => {
  const sinClasificar = rutas.filter((r) => !r.publica && !r.soloSesion && !PERMISOS.has(r.permiso ?? ''));
  expect(sinClasificar.map(nombre)).toEqual([]);
  expect(
    rutas
      .filter((r) => r.soloSesion)
      .map(nombre)
      .sort(),
  ).toEqual(SOLO_SESION);
  // Nada se borra de verdad: estas tres dan de baja y dejan rastro.
  expect(
    rutas
      .filter((r) => r.metodo === 'delete' && !r.soloSesion)
      .map(nombre)
      .sort(),
  ).toEqual(['delete agenda/bloqueos/:id', 'delete agenda/feriados/:id', 'delete tutor/bloqueos/:id']);
  expect(rutas.length).toBeGreaterThan(700);
});

it.each(['SIN_ROL', ...ROLES.map(({ codigo }) => codigo)])('%s: cada ruta responde según el catálogo', async (rol) => {
  const permisos = new Set(ROLES.find(({ codigo }) => codigo === rol)?.permisos ?? []);
  const pendientes = rutas.filter((r) => !r.publica && !r.soloSesion);
  const distintas: string[] = [];
  const trabajar = async () => {
    for (let ruta = pendientes.pop(); ruta; ruta = pendientes.pop()) {
      if ((await pasa(ruta, usuarios[rol])) !== permisos.has(ruta.permiso as string)) distintas.push(nombre(ruta));
    }
  };
  await Promise.all(Array.from({ length: 8 }, trabajar));
  expect(distintas).toEqual([]);
});

/** Escrita a mano desde la matriz acordada: el catálogo no puede cambiarla sin que se note. */
const ACORDADO: Array<[ruta: string, roles: string[]]> = [
  ['post contabilidad/reportes/periodos/1/reabrir', ['DIRECCION']],
  ['post contabilidad/reportes/periodos/1/cerrar', ['CONTADOR']],
  ['get contabilidad/gestiones/1/previa', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['put contabilidad/gestiones/1/apertura', ['CONTADOR']],
  ['post contabilidad/gestiones/1/cerrar', ['CONTADOR']],
  ['post contabilidad/gestiones/1/reabrir', ['DIRECCION']],
  ['post contabilidad/deudas/1/gestiones', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR']],
  ['post contabilidad/transaccion/con-movimientos', ['CONTADOR']],
  ['post contabilidad/venta/1/anular', ['CONTADOR']],
  ['post contabilidad/venta-clase/registrar-batch', ['CONTADOR']],
  ['post contabilidad/venta-producto/registrar', ['DIRECCION', 'ADMINISTRACION', 'CAJERO']],
  ['post personas/acceso', ['DIRECCION', 'ADMINISTRACION']],
  ['put seguridad/usuarios/1/roles', ['DIRECCION', 'ADMINISTRACION']],
  ['post personas/estudiante/registrar', ['DIRECCION', 'ADMINISTRACION', 'COORDINADOR_ACADEMICO']],
  ['post servicios_educativos/clase-por-hora', ['DIRECCION', 'ADMINISTRACION', 'COORDINADOR_ACADEMICO']],
  ['get personas/estudiante', ['DIRECCION', 'ADMINISTRACION', 'COORDINADOR_ACADEMICO', 'AUDITOR_LECTURA']],
  ['get contabilidad/pago-tutor', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['get tutor/clases', ['TUTOR_DOCENTE']],
  ['put tutor/clases/1/cerrar', ['TUTOR_DOCENTE']],
  ['get caja/ventas', ['DIRECCION', 'ADMINISTRACION', 'CAJERO']],
  ['post caja/cierres', ['DIRECCION', 'ADMINISTRACION', 'CAJERO']],
  ['get cierres-caja', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['post cierres-caja/1/revisar', ['CONTADOR']],
  // Quién puede de verdad lo exige el servicio: contabilidad o dirección.
  ['post cierres-caja/cerrar', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['get cierres-caja/sin-cerrar', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['post cierres-caja/1/reabrir', ['DIRECCION']],
  ['get contabilidad/transaccion', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['get infraestructura/tienda', ['DIRECCION', 'ADMINISTRACION', 'CAJERO', 'AUDITOR_LECTURA']],
  ['get auditoria', ['DIRECCION', 'AUDITOR_LECTURA']],
  ['get tutor/agenda', ['TUTOR_DOCENTE']],
  ['post tutor/citas/1/cerrar', ['TUTOR_DOCENTE']],
  ['get agenda/agenda', ['DIRECCION', 'ADMINISTRACION', 'COORDINADOR_ACADEMICO', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['post agenda/citas', ['DIRECCION', 'ADMINISTRACION', 'COORDINADOR_ACADEMICO']],
  ['post agenda/citas/1/iniciar', ['COORDINADOR_ACADEMICO']],
  ['post agenda/citas/1/registrar-dictada', ['COORDINADOR_ACADEMICO']],
  ['post contabilidad/paquetes', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'CAJERO']],
  ['get contabilidad/paquetes/catalogo', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'CAJERO']],
  ['get contabilidad/paquetes', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['get caja/paquetes', ['DIRECCION', 'ADMINISTRACION', 'CAJERO']],
  ['post contabilidad/paquetes/1/corregir', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'CAJERO']],
  ['post contabilidad/paquetes/1/retirar', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'CAJERO']],
  ['post contabilidad/paquetes/1/confirmar', ['CONTADOR']],
  ['post contabilidad/paquetes/1/observar', ['CONTADOR']],
  ['post contabilidad/paquetes/1/prorrogar', ['CONTADOR']],
  ['post contabilidad/declaraciones/1/saldo-a-favor', ['CONTADOR']],
  ['get contabilidad/pagos-qr', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['put contabilidad/pagos-qr/X', ['CONTADOR']],
  ['put agenda/citas/1/descuentos', ['DIRECCION', 'ADMINISTRACION', 'COORDINADOR_ACADEMICO']],
  ['post agenda/citas/1/rebajas/resolver', ['DIRECCION', 'ADMINISTRACION']],
  ['put tutor/citas/1/descuentos', ['TUTOR_DOCENTE']],
  ['post servicios_educativos/motivo-rebaja', ['DIRECCION', 'ADMINISTRACION']],
  ['get contabilidad/rebajas', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['post servicios_educativos/tarifa-clase', ['DIRECCION', 'ADMINISTRACION']],
  ['get contabilidad/declaraciones', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['post contabilidad/declaraciones/1/confirmar', ['CONTADOR']],
  ['post contabilidad/declaraciones/confirmar', ['CONTADOR']],
  ['post contabilidad/declaraciones/1/devolver', ['CONTADOR']],
  ['get contabilidad/deudas', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['post contabilidad/deudas/1/cobros', ['CONTADOR']],
  ['post contabilidad/rendicion/1/cobros', ['CONTADOR']],
  ['post contabilidad/liquidaciones/1/aprobar', ['CONTADOR']],
  ['get contabilidad/cuadre', ['DIRECCION', 'ADMINISTRACION', 'CONTADOR', 'AUDITOR_LECTURA']],
  ['get tutor/efectivo', ['TUTOR_DOCENTE']],
  ['patch servicios_educativos/pago-tutor-general/1', ['DIRECCION', 'ADMINISTRACION']],
  [
    'get servicios_educativos/pago-tutor-general',
    ['DIRECCION', 'ADMINISTRACION', 'COORDINADOR_ACADEMICO', 'CONTADOR', 'AUDITOR_LECTURA'],
  ],
  ['get tutor/por-regularizar', ['TUTOR_DOCENTE']],
];

it.each(ACORDADO)('%s: solo %p', async (linea, esperados) => {
  const [metodo, ruta] = linea.split(' ');
  const operativos = ROLES.filter(({ clase }) => clase === 'OPERATIVO').map(({ codigo }) => codigo);
  const pasan: string[] = [];
  for (const rol of operativos) {
    if (await pasa({ metodo, ruta } as Ruta, usuarios[rol])) pasan.push(rol);
  }
  expect(pasan).toEqual(esperados);
});
