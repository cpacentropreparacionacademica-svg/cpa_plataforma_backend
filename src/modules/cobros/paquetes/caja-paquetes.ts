import type { EntityManager } from 'typeorm';
import { YA_NO_PUEDE } from '../../../common/permisos/permisos-efectivos';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { tiendaDeLaCaja } from '../../contabilidad/venta-producto/tienda-activa';
import { hoyDe } from '../cobros.comun';
import { origenDelEfectivo, Origen, SalidaPedida } from './salida-de-caja';
import type { SesionPaquetes } from './sesion-paquetes';

/** En qué caja queda lo cobrado. Quien no cierra una caja lo entrega a contabilidad: no hay tienda. */
export async function tiendaDeQuienVende(
  manager: EntityManager,
  { tieneCaja, veTodos }: Pick<SesionPaquetes, 'tieneCaja' | 'veTodos'>,
  idTienda?: string | null,
): Promise<number | null> {
  if (!tieneCaja) return null;
  try {
    return await tiendaDeLaCaja(manager, idTienda);
  } catch (error) {
    const codigo = error instanceof ErrorNegocio && (error.getResponse() as { error: { code: string } }).error.code;
    if (veTodos && codigo === 'SIN_TIENDA_ACTIVA') return null;
    throw error;
  }
}

/** De nadie, si se dice por qué. */
const salvo = (columna: string) => `CASE WHEN $4::varchar IS NULL THEN ${columna} END`;

/** Lo que cobró un cajero entra a su caja con la fecha en que lo recibió. */
export async function cobrarEnCaja(
  manager: EntityManager,
  idPaquete: string,
  fecha: string,
  idPersona: string,
  sinCaja: string | null = null,
) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (id_paquete_alumno, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario, motivo_sin_caja)
     SELECT id_paquete_alumno, 'COBRO', $2, ${salvo('id_usuario_creador')}, ${salvo('id_tienda')}, efectivo, qr, numero || ' · ' || nombre, $3, $4
       FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1 AND id_tienda IS NOT NULL AND efectivo + qr > 0`,
    [idPaquete, fecha, idPersona, sinCaja],
  );
}

/** Igual, con el cobro de una matrícula. */
export async function cobrarMatriculaEnCaja(
  manager: EntityManager,
  id: string,
  fecha: string,
  idPersona: string,
  sinCaja: string | null = null,
) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (id_declaracion, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario, motivo_sin_caja)
     SELECT d.id_declaracion, 'COBRO', $2, ${salvo('d.id_usuario_creador')}, ${salvo('d.id_tienda')}, a.efectivo, a.qr,
            left(d.numero || ' · Matrícula · ' || cv.nombre_version, 300), $3, $4
       FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
       JOIN servicios_educativos.inscripcion_curso i USING (id_inscripcion)
       JOIN servicios_educativos.curso_version cv USING (id_curso_version)
      WHERE d.id_declaracion = $1 AND d.id_tienda IS NOT NULL AND a.efectivo + a.qr > 0`,
    [id, fecha, idPersona, sinCaja],
  );
}

/** Igual, con un cobro de ventanilla entero. */
export async function cobrarCobroEnCaja(
  manager: EntityManager,
  id: string,
  fecha: string,
  idPersona: string,
  sinCaja: string | null = null,
) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (id_cobro, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario, motivo_sin_caja)
     SELECT c.id_cobro, 'COBRO', $2, ${salvo('c.id_usuario_creador')}, ${salvo('c.id_tienda')}, c.efectivo, c.qr,
            left(c.numero || ' · ' || (SELECT string_agg(r.concepto, ', ' ORDER BY r.orden) FROM contabilidad.cobro_caja_renglon r
                                        WHERE r.id_cobro = c.id_cobro AND r.version = c.version), 300), $3, $4
       FROM contabilidad.cobro_caja c WHERE c.id_cobro = $1 AND c.id_tienda IS NOT NULL AND c.efectivo + c.qr > 0`,
    [id, fecha, idPersona, sinCaja],
  );
}

type Documento = 'id_paquete_alumno' | 'id_declaracion' | 'id_cobro';

interface Deshacer {
  fecha: string;
  idPersona: string;
  salida?: SalidaPedida;
  /** No sale dinero: se corrige cuánto se cobró. */
  corrige?: { sinCaja: string | null };
}

const DE_CADA = {
  id_paquete_alumno: { tabla: 'contabilidad.paquete_alumno', cobrar: cobrarEnCaja },
  id_declaracion: { tabla: 'contabilidad.declaracion_cobro', cobrar: cobrarMatriculaEnCaja },
  id_cobro: { tabla: 'contabilidad.cobro_caja', cobrar: cobrarCobroEnCaja },
};

/**
 * Se anotó mal cuánto se cobró: sale lo anterior y entra lo corregido, hoy y en la caja de quien cobró, lo corrija quien
 * lo corrija. Si ya no está, no se le abre otra caja: la diferencia queda sin caja.
 */
export async function corregirEnCaja(
  manager: EntityManager,
  id: string,
  { fecha, idPersona }: { fecha: string; idPersona: string },
  documento: Documento,
) {
  const { tabla, cobrar } = DE_CADA[documento];
  const [{ de_nadie }] = (await manager.query(
    `SELECT ${YA_NO_PUEDE('d.id_usuario_creador', 'CAJA.MI_CIERRE.CERRAR')} AND NOT (
              EXISTS (SELECT 1 FROM contabilidad.v_movimiento_caja m
                       WHERE m.cajero = d.id_usuario_creador AND m.id_tienda = d.id_tienda AND m.fecha = $2::date)
              AND NOT EXISTS (SELECT 1 FROM contabilidad.cierre_caja k WHERE k.id_cajero = d.id_usuario_creador
                                 AND k.id_tienda = d.id_tienda AND k.fecha = $2::date AND k.estado <> 'REABIERTO')) AS de_nadie
       FROM ${tabla} d WHERE d.${documento} = $1`,
    [id, fecha],
  )) as Array<{ de_nadie: boolean }>;
  const sinCaja = de_nadie ? 'Corrección de un cobro: quien lo cobró ya no tiene caja' : null;
  await deshacerEnCaja(manager, id, { fecha, idPersona, corrige: { sinCaja } }, documento);
  await cobrar(manager, id, fecha, idPersona, sinCaja);
}

/**
 * Saca de caja lo que ese documento había dejado. Vuelve a salir de la misma caja si la deshace su cajero o si es del
 * mismo día; si no, quien entrega el efectivo dice de cuál: la de quien cobró ya se contó, y puede que ni trabaje aquí.
 */
export async function deshacerEnCaja(
  manager: EntityManager,
  id: string,
  { fecha, idPersona, salida = {}, corrige }: Deshacer,
  documento: Documento = 'id_paquete_alumno',
) {
  const hoy = await hoyDe(manager);
  const [queda] = (await manager.query(
    `SELECT SUM(c.efectivo)::text AS efectivo, SUM(c.qr)::text AS qr, left('Deshace ' || MIN(c.glosa), 300) AS glosa,
            u.cajero, u.tienda, u.motivo, (u.cajero = $2 OR u.fecha = $3::date) AS suya
       FROM contabilidad.caja_paquete c
       CROSS JOIN LATERAL (SELECT id_cajero::text AS cajero, id_tienda::text AS tienda, fecha, motivo_sin_caja AS motivo
                             FROM contabilidad.caja_paquete WHERE ${documento} = $1 AND tipo = 'COBRO' ORDER BY id_cajero IS NULL, id_movimiento DESC LIMIT 1) u
      WHERE c.${documento} = $1 GROUP BY u.cajero, u.tienda, u.fecha, u.motivo HAVING SUM(c.efectivo) + SUM(c.qr) > 0`,
    [id, idPersona, hoy],
  )) as Array<{ efectivo: string; qr: string; glosa: string; suya: boolean | null } & Origen>;
  if (!queda) return;
  const { efectivo, qr, glosa } = queda;
  const sacar = ({ cajero, tienda, motivo }: Origen, dia: string, parte: { efectivo: string; qr: string }) =>
    manager.query(
      `INSERT INTO contabilidad.caja_paquete (${documento}, tipo, fecha, id_cajero, id_tienda, motivo_sin_caja, efectivo, qr, glosa, id_usuario)
       SELECT $1, 'ANULACION', $2, $3, $4, $5, -$6::numeric, -$7::numeric, $8, $9 WHERE $6::numeric + $7::numeric > 0`,
      [id, dia, cajero, tienda, motivo, parte.efectivo, parte.qr, glosa, idPersona],
    );
  if (corrige || (queda.suya && !salida.caja && !salida.fuera_de_caja)) {
    await sacar(corrige?.sinCaja ? { cajero: null, tienda: null, motivo: corrige.sinCaja } : queda, fecha, {
      efectivo,
      qr,
    });
    return;
  }
  // Lo pagado por QR está en el banco: no sale del cajón de nadie.
  await sacar({ cajero: null, tienda: null, motivo: 'Se pagó por QR' }, fecha, { efectivo: '0', qr });
  if (!Number(efectivo)) return;
  const origen = await origenDelEfectivo(manager, idPersona, salida, { importe: efectivo });
  await sacar(origen, hoy, { efectivo, qr: '0' });
}
