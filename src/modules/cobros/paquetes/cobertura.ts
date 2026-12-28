import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { Db } from '../cobros.comun';
import { valorDeMinutos } from '../dominio/cuadre';
import { COMPRADO, PRIMERO_EL_QUE_VENCE, repartirMinutos, VALE } from './reservas.service';

/** De una clase por venir, lo que ya cubren las horas compradas y lo que falta pagar en dinero. */
export interface Cobertura {
  cubierta_minutos: number;
  cubierta: 'TODA' | 'PARTE' | 'NO';
  por_pagar: string;
}

/** Horas que se están vendiendo ahora mismo y todavía no están en la base. */
export interface HorasNuevas {
  minutos: number;
  desde: string;
  vence: string | null;
}

/** El cobro que se corrige: de sus paquetes solo cuentan los que siguen en él. */
interface EnCobro {
  idCobro: string | null;
  conservados: string[];
  nuevas: HorasNuevas[];
}

interface Paquete {
  id: string;
  libres: number;
  vence: string | null;
}

export interface ClasePorVenir {
  id_cita: string;
  fecha: string;
  minutos: number;
  /** Sin la rebaja: con él se valoran las horas. */
  precio: string;
  corresponde: string;
  pagado: string;
  paquetes: Paquete[];
}

const NADIE: EnCobro = { idCobro: null, conservados: [], nuevas: [] };

/**
 * Reparte las horas libres entre todas las clases que el alumno tiene pendientes, por fecha, como las
 * tomaría cada una al cerrarse: sirve el paquete que vale ese día y primero el que vence antes. La clase
 * que ya tiene su anticipo no las gasta; la que lo tiene en parte, solo por lo que le falta.
 */
export async function coberturaDeClases(
  db: Db,
  idEstudiante: string,
  { idCobro, conservados, nuevas }: EnCobro = NADIE,
): Promise<Map<string, Cobertura>> {
  const clases = (await db.query(
    `SELECT x.*, (SELECT COALESCE(json_agg(json_build_object('id', p.id_paquete_alumno::text, 'vence', p.vence,
                            'libres', p.minutos - p.reservados - p.usados - p.vencidos) ORDER BY ${PRIMERO_EL_QUE_VENCE}), '[]')
                    FROM contabilidad.paquete_alumno p
                   WHERE p.id_estudiante = $1 AND ${VALE('p', 'x.fecha::date')} AND p.minutos > p.reservados + p.usados + p.vencidos
                     AND CASE WHEN p.id_cobro = $2::bigint THEN p.id_paquete_alumno = ANY ($3::bigint[]) ELSE ${COMPRADO('p')} END) AS paquetes
       FROM (SELECT c.id_cita::text, c.inicio, COALESCE(k.hora_llegada, c.inicio)::date::text AS fecha,
                    (EXTRACT(EPOCH FROM c.fin - c.inicio) / 60)::int AS minutos, a.precio::text,
                    -- Lo mismo que ve el tutor: si la rebaja se rechaza, la diferencia queda como deuda.
                    (a.precio - COALESCE(a.descuento_monto, 0))::numeric(12,2)::text AS corresponde,
                    COALESCE((SELECT SUM(v.importe) FROM contabilidad.v_anticipo_de_clase v WHERE v.id_cita = c.id_cita AND v.id_estudiante = $1
                                 AND v.numero <> contabilidad.fn_documento_en_curso()), 0)::numeric(12,2)::text AS pagado
               FROM servicios_educativos.cita_estudiante a JOIN servicios_educativos.cita c USING (id_cita)
               LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = c.id_clase
              WHERE a.id_estudiante = $1 AND a.estado <> 'RETIRADO' AND c.estado IN ('PROGRAMADA', 'EN_CURSO')
                AND c.estado_registro = 'Activo' AND a.precio > 0) x
      ORDER BY x.inicio, x.id_cita::bigint`,
    [idEstudiante, idCobro, conservados],
  )) as ClasePorVenir[];
  const tomados = new Map<string, number>();
  return new Map(clases.map((clase) => [clase.id_cita, cubrir(clase, nuevas, tomados)]));
}

export function cubrir(clase: ClasePorVenir, nuevas: HorasNuevas[], tomados: Map<string, number>): Cobertura {
  const { fecha, minutos } = clase;
  const [precio, corresponde] = [aCentavos(clase.precio), aCentavos(clase.corresponde)];
  const falta = Math.max(corresponde - aCentavos(clase.pagado), 0);
  if (!falta) return { cubierta_minutos: 0, cubierta: 'NO', por_pagar: '0.00' };
  const necesita = Math.ceil((minutos * falta) / corresponde);
  const recientes = nuevas.flatMap(({ desde, vence, ...una }, i) =>
    desde <= fecha && (!vence || vence >= fecha) ? [{ id: `nuevo-${i}`, vence, libres: una.minutos }] : [],
  );
  const sirven = [...clase.paquetes, ...recientes]
    .map((paquete) => ({ ...paquete, libres: paquete.libres - (tomados.get(paquete.id) ?? 0) }))
    // Los nuevos van al final: con igual vencimiento se usan después.
    .sort((a, b) => (a.vence ?? '9999').localeCompare(b.vence ?? '9999'));
  const { partes, faltan } = repartirMinutos(sirven, necesita);
  for (const { id, minutos: parte } of partes) tomados.set(id, (tomados.get(id) ?? 0) + parte);
  const cubierta_minutos = necesita - faltan;
  // Si alcanzan para todo lo que necesita, el redondeo no deja centavos sueltos.
  const porPagar = faltan ? falta - valorDeMinutos(precio, minutos, cubierta_minutos, falta) : 0;
  const cubierta = !cubierta_minutos ? 'NO' : porPagar ? 'PARTE' : 'TODA';
  return { cubierta_minutos, cubierta, por_pagar: aImporte(porPagar) };
}
