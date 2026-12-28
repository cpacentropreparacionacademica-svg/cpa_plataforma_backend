import type { DataSource } from 'typeorm';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import type { AuthUser } from '../../../common/types/auth-user.type';
import { conflicto, exigirNoSerAlumno, noEncontrado, separacion } from '../cobros.comun';
import type { PaqueteFila } from './paquetes.lectura';

/** Quién mira o vende paquetes, y hasta dónde llega. */
export interface SesionPaquetes {
  idPersona: string;
  /** Cierra una caja: lo que cobre entra en ella. */
  tieneCaja: boolean;
  /** Ve los de todos. Sin esto, solo los que vendió. */
  veTodos: boolean;
  vende: boolean;
  confirma: boolean;
  anula: boolean;
}

export async function sesionDePaquetes(dataSource: DataSource, usuario: AuthUser | undefined): Promise<SesionPaquetes> {
  const idPersona = String(usuario?.idPersona);
  const { permisos, superUsuario } = await leerCuentaDeAcceso(dataSource, idPersona);
  const todo = superUsuario || usuario?.es_super_usuario === true;
  const puede = (permiso: string) => todo || permisos.has(permiso);
  return {
    idPersona,
    tieneCaja: permisos.has('CAJA.MI_CIERRE.CERRAR'),
    veTodos: puede('CONTABILIDAD.PAQUETE.READ'),
    vende: puede('CONTABILIDAD.PAQUETE.VENDER'),
    confirma: puede('CONTABILIDAD.DECLARACION.CONFIRMAR'),
    anula: puede('CONTABILIDAD.TRANSACCION.REVERT'),
  };
}

export const sinConfirmar = ({ estado }: Pick<PaqueteFila, 'estado'>) =>
  estado === 'POR_CONFIRMAR' || estado === 'OBSERVADO';

/** Lo ajeno responde como lo inexistente. */
export function exigirSuyo(sesion: SesionPaquetes, fila: PaqueteFila): void {
  if (!sesion.veTodos && fila.vendido.por !== sesion.idPersona) throw noEncontrado('No se encontró el paquete.');
}

/** Vendido dentro de un cobro, se revisa, corrige o anula con todo el cobro. */
export function exigirSinCobro({ numero, cobro }: Pick<PaqueteFila, 'numero' | 'cobro'>): void {
  if (!cobro) return;
  throw conflicto(
    'PAQUETE_DE_COBRO',
    `El paquete ${numero} se vendió en el cobro ${cobro.numero}: hazlo desde ese cobro.`,
    {
      cobro,
    },
  );
}

export function exigirSinConfirmar(fila: PaqueteFila): void {
  if (sinConfirmar(fila)) return;
  throw conflicto('TRANSICION_NO_PERMITIDA', `El paquete ${fila.numero} ya no está por confirmar.`);
}

/** Sin confirmar todavía no hay dinero en los libros que vencer ni horas que prorrogar. */
export function exigirConfirmado(fila: PaqueteFila): void {
  if (!sinConfirmar(fila)) return;
  throw conflicto('PAQUETE_POR_CONFIRMAR', `El paquete ${fila.numero} todavía no se confirmó.`, {
    paquetes: [fila.numero],
  });
}

/** Ni quien vendió, ni quien corrigió la venta, ni el propio alumno confirma ese dinero. */
export function exigirOtroQueVendio(sesion: SesionPaquetes, fila: PaqueteFila): void {
  exigirNoSerAlumno(sesion.idPersona, [fila.alumno.id]);
  if (!fila.vendedores.includes(sesion.idPersona)) return;
  throw separacion('Tú vendiste este paquete: su dinero tiene que confirmarlo otra persona.');
}

/** Lo que esta sesión puede hacer con el paquete. Los servicios lo vuelven a exigir. */
export function accionesDePaquete(sesion: SesionPaquetes, fila: PaqueteFila, enBanco: boolean | null): string[] {
  const espera = sinConfirmar(fila) && !fila.cobro;
  const suyo = fila.vendido.por === sesion.idPersona;
  const ajeno = fila.alumno.id !== sesion.idPersona;
  const revisa = espera && ajeno && sesion.confirma && !fila.vendedores.includes(sesion.idPersona);
  const sinUso = !fila.cobro && fila.reservados + fila.usados + fila.vencidos === 0 && fila.estado !== 'ANULADO';
  const vigente = fila.estado === 'VIGENTE' || fila.estado === 'VENCIDO';
  return (
    [
      ['CONFIRMAR', revisa && enBanco !== false],
      ['OBSERVAR', revisa],
      ['CORREGIR', espera && fila.estado === 'OBSERVADO' && sesion.vende && (suyo || sesion.veTodos)],
      ['RETIRAR', espera && sinUso && sesion.vende && (suyo || sesion.veTodos)],
      ['PRORROGAR', vigente && ajeno && fila.vence !== null && sesion.confirma],
      [
        'PASAR_A_FAVOR',
        vigente &&
          ajeno &&
          sesion.vende &&
          !fila.horas_a_favor &&
          fila.minutos > fila.reservados + fila.usados + fila.vencidos,
      ],
      ['ANULAR', sinUso && ajeno && sesion.anula],
    ] as Array<[string, boolean]>
  )
    .filter(([, si]) => si)
    .map(([accion]) => accion);
}
