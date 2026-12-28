import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { motivoDeRebaja } from '../../agenda/servicios/motivo-rebaja';
import { ReglasService } from '../../agenda/servicios/reglas.service';
import { conflicto, Db, hoyDe, separacion } from '../../cobros/cobros.comun';
import { conCampo, MatriculaACobrar, PagoMatricula } from '../../cobros/matriculas/cobro-matricula.service';
import { tiendaDeQuienVende } from '../../cobros/paquetes/caja-paquetes';
import { Cuerpo } from '../dominio/cuerpo';
import { RegistroService, Tarea } from '../registro.service';

/** Lo ya acordado en la matrícula, tal como está guardado. */
export interface Acordado {
  precio: string | null;
  descuento_monto: string | null;
  descuento_motivo: string | null;
  descuento_motivo_codigo: string | null;
  descuento_por: string | null;
  descuento_por_autorizar: string;
  descuento_autorizado: string | null;
}

export interface MatriculaFila extends Acordado {
  id: string;
  id_estudiante: string;
  estudiante: string;
  id_curso_version: string;
  fecha_inscripcion: string;
  estado: 'ACTIVA' | 'RETIRADA' | 'FINALIZADA';
  anulada: boolean;
  sin_cobro_motivo: string | null;
  id_usuario_creador: string | null;
  curso: string;
  precio_del_curso: string | null;
}

/** Lo que cambió del precio desde la última vez. Los importes van como texto. */
const COLUMNAS = [
  ...['precio', 'descuento_monto', 'descuento_motivo', 'descuento_motivo_codigo', 'descuento_por', 'descuento_en'],
  ...['descuento_por_autorizar', 'descuento_autorizado', 'descuento_rechazado', 'descuento_resuelto_por'],
  ...['descuento_resuelto_en', 'descuento_resuelto_motivo', 'sin_cobro_motivo', 'sin_cobro_por', 'sin_cobro_en'],
  ...['proporcional_clases', 'proporcional_de'],
] as const;
export type CambioMatricula = Partial<Record<(typeof COLUMNAS)[number], string | Date | null>>;

/** Solo por aquí se escribe el precio de una matrícula: la base rechaza cualquier otro camino. */
export async function escribirAcuerdo(db: Db, id: string, cambio: CambioMatricula): Promise<void> {
  const columnas = COLUMNAS.filter((columna) => columna in cambio);
  await db.query(`SELECT set_config('cpa.matricula_motor', 'si', true)`);
  await db.query(
    `UPDATE servicios_educativos.inscripcion_curso SET ${columnas.map((c, i) => `${c} = $${i + 2}`).join(', ')}
      WHERE id_inscripcion = $1`,
    [id, ...columnas.map((columna) => cambio[columna])],
  );
  await db.query(`SELECT set_config('cpa.matricula_motor', '', true)`);
}

/** Vuelve a entrar después de anularse: el acuerdo anterior ya no rige. */
export const SIN_ACUERDO = {
  ...{ precio: null, proporcional_clases: null, proporcional_de: null },
  ...{ descuento_monto: null, descuento_motivo: null, descuento_motivo_codigo: null, descuento_por: null },
  ...{ descuento_en: null, descuento_por_autorizar: '0', descuento_autorizado: null, descuento_rechazado: null },
  ...{ descuento_resuelto_por: null, descuento_resuelto_en: null, descuento_resuelto_motivo: null },
};

/**
 * El total acordado, con las reglas de una clase: hasta el límite rige ya; lo que pasa lo autoriza
 * otra persona, también a administración. Sin `total_acordado` vale lo que ya estaba.
 */
export async function acordar(
  registro: RegistroService,
  reglas: ReglasService,
  tarea: Tarea,
  cobro: Cuerpo,
  matricula: MatriculaFila,
  precio: string,
  /** De cuántas clases sale ese precio; sin decirlo, no cambia lo anotado. */
  parte?: Pick<CambioMatricula, 'proporcional_clases' | 'proporcional_de'>,
): Promise<MatriculaACobrar> {
  const { manager } = tarea;
  const actor = String(tarea.actor);
  const total = cobro.decimal('total_acordado');
  // Al pasar a un precio en proporción, la rebaja que ya tenía se reduce igual: nadie la pierde ni la gana.
  const cambia = matricula.precio !== null && aCentavos(matricula.precio) !== aCentavos(precio);
  const escala = (importe: string | null) =>
    cambia
      ? Math.round((aCentavos(importe) * aCentavos(precio)) / Math.max(aCentavos(matricula.precio), 1))
      : aCentavos(importe);
  const previa = escala(matricula.descuento_monto);
  const rebaja = total === null ? previa : aCentavos(precio) - aCentavos(total);
  if (rebaja < 0) {
    const mensaje = `El total acordado no puede pasar del precio del curso, Bs ${precio}.`;
    throw cobro.error('total_acordado', mensaje, 'ACORDADO_MAYOR_AL_PRECIO', HttpStatus.UNPROCESSABLE_ENTITY);
  }
  const porque = {
    motivo_rebaja: cobro.texto('motivo_rebaja', 40),
    detalle_rebaja: cobro.texto('detalle_rebaja', 150),
  };
  const igual = rebaja === previa && matricula.precio !== null;
  const motivo = !rebaja
    ? null
    : igual && !porque.motivo_rebaja
      ? { descuento_motivo: matricula.descuento_motivo, descuento_motivo_codigo: matricula.descuento_motivo_codigo }
      : await conCampo(() => motivoDeRebaja(manager, porque));
  let porAutorizar = igual ? escala(matricula.descuento_por_autorizar) : 0;
  if (rebaja && !igual) {
    await registro.exigir(tarea, 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR', 'rebajar el precio de un curso');
    if (matricula.id_estudiante === actor)
      throw separacion('No puedes rebajarte el precio a ti: tiene que hacerlo otra persona.');
    const { rebaja_maxima_porcentaje: maximo } = await reglas.vigente(manager, await hoyDe(manager));
    const limite = Math.floor((aCentavos(precio) * Math.round(maximo * 100)) / 10_000);
    porAutorizar = Math.max(rebaja - Math.max(limite, escala(matricula.descuento_autorizado)), 0);
  }
  const rebajadaPor = rebaja ? (igual ? matricula.descuento_por : actor) : null;
  await escribirAcuerdo(manager, matricula.id, {
    ...{ precio, sin_cobro_motivo: null, sin_cobro_por: null, sin_cobro_en: null, ...parte },
    ...(igual && !porque.motivo_rebaja && !cambia
      ? {}
      : {
          descuento_monto: rebaja ? aImporte(rebaja) : null,
          descuento_motivo: motivo?.descuento_motivo ?? null,
          descuento_motivo_codigo: motivo?.descuento_motivo_codigo ?? null,
          descuento_por: rebajadaPor,
          descuento_en: rebaja ? new Date() : null,
          descuento_por_autorizar: aImporte(porAutorizar),
        }),
    ...(igual ? {} : { descuento_rechazado: null }),
  });
  return {
    ...{ id: matricula.id, idEstudiante: matricula.id_estudiante, precio: aCentavos(precio) },
    ...{ rebaja, porAutorizar, motivo: motivo?.descuento_motivo ?? null, rebajadaPor },
  };
}

export const leerPago = (cobro: Cuerpo): PagoMatricula => ({
  efectivo: cobro.decimal('efectivo') ?? undefined,
  qr: cobro.decimal('qr') ?? undefined,
  referencia_qr: cobro.texto('referencia_qr', 80),
  qr_total: cobro.decimal('qr_total'),
  saldo_a_favor: cobro.decimal('saldo_a_favor') ?? undefined,
  debe: cobro.decimal('debe') ?? undefined,
  queda_a_favor: cobro.decimal('queda_a_favor') ?? undefined,
});

/** La caja de quien cobra. Coordinación no cierra caja: entrega el dinero a contabilidad. */
export async function cajaDeQuienCobra({ manager, actor }: Tarea, cobro: Cuerpo): Promise<number | null> {
  const { permisos } = await leerCuentaDeAcceso(manager, actor);
  const caja = { tieneCaja: permisos.has('CAJA.MI_CIERRE.CERRAR'), veTodos: true };
  return conCampo(() => tiendaDeQuienVende(manager, caja, cobro.id('id_tienda')));
}

/** Requiere el turno de la agenda. Bloquea la matrícula. */
export async function tomarMatricula({ manager }: Tarea, id: string): Promise<MatriculaFila> {
  const [fila] = /^[1-9]\d{0,17}$/.test(id)
    ? ((await manager.query(
        `SELECT i.id_inscripcion::text AS id, i.id_estudiante::text, i.id_curso_version::text, i.estado, i.fecha_inscripcion::text,
                CONCAT_WS(' ', p.nombres, p.apellidos) AS estudiante, i.precio::text, i.descuento_monto::text,
                i.descuento_motivo, i.descuento_motivo_codigo, i.descuento_por::text, i.descuento_por_autorizar::text,
                i.descuento_autorizado::text, i.sin_cobro_motivo, i.id_usuario_creador::text, pe.nombre AS curso,
                LOWER(COALESCE(i.estado_registro, 'activo')) <> 'activo' AS anulada,
                COALESCE(cv.precio_version, pe.precio_base)::numeric(12,2)::text AS precio_del_curso
           FROM servicios_educativos.inscripcion_curso i
           JOIN servicios_educativos.curso_version cv USING (id_curso_version)
           JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
           JOIN persona.persona p ON p.id_persona = i.id_estudiante
          WHERE i.id_inscripcion = $1 FOR UPDATE OF i`,
        [id],
      )) as MatriculaFila[])
    : [];
  if (!fila) throw new ErrorNegocio(404, 'No se encontró la matrícula.', { code: 'NO_ENCONTRADO' });
  if (fila.anulada) throw conflicto('MATRICULA_ANULADA', `La matrícula de ${fila.estudiante} ya está anulada.`);
  return fila;
}
