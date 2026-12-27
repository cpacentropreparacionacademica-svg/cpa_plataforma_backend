import { AppModule } from '../../src/app.module';
import { avisosDeSeparacion, ROLES } from '../../src/common/permisos/roles.catalogo';
import { cubre, esPermisoPropio, PERMISOS } from '../../src/common/permisos/permisos.catalogo';
import { crearEntorno, Entorno } from '../etapa1/entorno';
import { rutasDe } from '../support/rutas';

jest.setTimeout(180000);

let e: Entorno;
beforeAll(async () => {
  e = await crearEntorno('catalogo');
});
afterAll(() => e?.cerrar());

const rutas = rutasDe(AppModule);

describe('Un solo catálogo de permisos', () => {
  it('lo que exigen las rutas es exactamente lo que hay en el catálogo', () => {
    // El de crear un cargo depende de lo que se cobra: lo exige `exigirPoderCargar`, no la ruta.
    const exigidos = new Set([...rutas.map(({ permiso }) => permiso).filter(Boolean), 'CAJA.CARGO.CREAR']);
    expect([...PERMISOS.keys()].sort()).toEqual([...exigidos].sort());
  });

  it('la base tiene activos esos permisos y ninguno más', async () => {
    const filas = await e.sql(
      `SELECT codigo, descripcion, modulo FROM seguridad.permiso WHERE LOWER(estado_registro) = 'activo' ORDER BY codigo`,
    );
    const catalogo = [...PERMISOS.values()].map(({ codigo, descripcion, modulo }) => ({ codigo, descripcion, modulo }));
    const orden = (a: { codigo: string }, b: { codigo: string }) => (a.codigo < b.codigo ? -1 : 1);
    expect(filas.sort(orden as never)).toEqual(catalogo.sort(orden));
  });

  it('la base concede a cada rol lo que dice el código, ni más ni menos', async () => {
    const filas = await e.sql(
      `SELECT r.codigo, r.clase, ARRAY(
                SELECT p.codigo FROM seguridad.rol_permiso rp JOIN seguridad.permiso p USING (id_permiso)
                 WHERE rp.id_rol = r.id_rol AND LOWER(p.estado_registro) = 'activo') AS permisos
         FROM seguridad.rol r`,
    );
    const enBase = Object.fromEntries(filas.map((r) => [r.codigo, [r.clase, r.permisos.sort()]]));
    expect(enBase).toEqual(Object.fromEntries(ROLES.map((r) => [r.codigo, [r.clase, [...r.permisos].sort()]])));
  });

  it('un permiso propio existe si y solo si la ruta restringe por la sesión', () => {
    for (const ruta of rutas.filter(({ permiso }) => permiso)) {
      expect([ruta.ruta, ruta.soloLoMio]).toEqual([ruta.ruta, esPermisoPropio(ruta.permiso as string)]);
    }
    for (const { propioDe } of PERMISOS.values()) if (propioDe) expect(PERMISOS.has(propioDe)).toBe(true);
  });
});

describe('Separación de funciones', () => {
  it('ningún rol operativo junta funciones incompatibles', () => {
    const operativos = ROLES.filter(({ clase }) => clase === 'OPERATIVO');
    expect(operativos).toHaveLength(7);
    for (const rol of operativos)
      expect([rol.codigo, avisosDeSeparacion(new Set(rol.permisos))]).toEqual([rol.codigo, []]);
  });

  it('avisa cuando una persona las junta', () => {
    const suma = new Set(
      ROLES.filter(({ codigo }) => ['CONTADOR', 'DIRECCION'].includes(codigo)).flatMap((r) => r.permisos),
    );
    expect(avisosDeSeparacion(suma)).toHaveLength(2);
  });

  it('reabrir es solo de dirección y la auditoría solo de dirección, auditor y superusuario', () => {
    const con = (permiso: string) => ROLES.filter((r) => r.permisos.includes(permiso)).map((r) => r.codigo);
    expect(con('CONTABILIDAD.PERIODO.REABRIR')).toEqual(['DIRECCION']);
    expect(con('CONTABILIDAD.GESTION.REABRIR')).toEqual(['DIRECCION']);
    expect(con('CAJA.CIERRES.REABRIR')).toEqual(['DIRECCION']);
    expect(con('AUDITORIA.VER')).toEqual(['DIRECCION', 'AUDITOR_LECTURA', 'SUPER_ADMIN']);
  });

  it('el auditor no tiene nada que escriba', () => {
    const auditor = ROLES.find(({ codigo }) => codigo === 'AUDITOR_LECTURA');
    expect(auditor?.permisos.filter((codigo) => !/\.(READ|VER)$/.test(codigo))).toEqual([]);
  });

  it('administración puede dar el rol de tutor, pero no el de contador ni el de dirección', () => {
    const de = (codigo: string) => ROLES.find((rol) => rol.codigo === codigo)?.permisos ?? [];
    const puedeDar = (rol: string) => de(rol).every((codigo) => cubre(new Set(de('ADMINISTRACION')), codigo));
    expect(['TUTOR_DOCENTE', 'COORDINADOR_ACADEMICO', 'CAJERO', 'CONTADOR', 'DIRECCION'].map(puedeDar)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});
