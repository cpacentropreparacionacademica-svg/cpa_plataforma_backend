import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { sinTildes } from '../../../common/utils/sql.util';
import { parametro } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { RECUPERADO } from '../castigos/castigos.lectura';
import { exigirId, hoyDe, noEncontrado, nombreDe } from '../cobros.comun';
import {
  APLICADO,
  CONCEPTO_EN_CAJA,
  DE_APLICADO,
  DE_COBRO,
  DESDE,
  DOCUMENTO,
  porRevisarDe,
  REBAJA_POR_REVISAR,
} from '../deudas/deudas.lectura';
import { COBRADO_POR_REVISAR } from '../deudas/saldo-a-favor';
import { previstos } from '../horas-a-favor/respaldo';
import { coberturaDeClases } from '../paquetes/cobertura';
import { COMPRADO } from '../paquetes/reservas.service';
import { LimiteDeRebaja } from './limite-de-rebaja';
import { DEBE_SIN_CONFIRMAR, porConfirmar } from './renglon-por-confirmar';

const HOY = `${AHORA}::date`;
/** Lo que falta de una deuda sin lo que ya se cobró y espera el check. */
export const LIBRE = `GREATEST(p.saldo - contabilidad.fn_apartado_partida(p.id_partida), 0)`;
const DEBE = (alumno: string) => `COALESCE((SELECT SUM(${LIBRE}) FROM contabilidad.partida_abierta p
  WHERE p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.id_estudiante = ${alumno} AND p.saldo > 0), 0)`;

/**
 * Quien se dio de baja sigue en caja mientras haya algo que cobrarle o que devolverle. Una deuda castigada
 * también: es lo único que se le puede cobrar.
 */
export const EN_CAJA = (alumno: string) => `(${alumno}.estado_registro IS NOT FALSE
  OR EXISTS (SELECT 1 FROM contabilidad.partida_abierta x WHERE x.id_estudiante = ${alumno}.id_persona AND x.saldo <> 0)
  OR EXISTS (SELECT 1 FROM contabilidad.castigo_deuda x WHERE x.id_estudiante = ${alumno}.id_persona AND x.estado = 'APROBADO')
  OR EXISTS (SELECT 1 FROM contabilidad.cobro_caja x WHERE x.id_estudiante = ${alumno}.id_persona AND x.estado IN ('POR_REVISAR', 'OBSERVADO'))
  OR EXISTS (${DEBE_SIN_CONFIRMAR(`${alumno}.id_persona`)}))`;

export interface AlumnoEnCaja {
  id: string;
  nombre: string;
  codigo: string | null;
  /** Falso si se dio de baja: solo se le cobra lo que debe. */
  activo: boolean;
}

interface Pendiente {
  id_partida: string;
  documento: string;
  concepto: string;
  fecha: string;
  dias: number;
  total: string;
  saldo: string;
  pagado: string;
  rebajado: string;
  castigado: string;
  por_revisar: string;
  por_revisar_pagado: string;
  por_revisar_rebajado: string;
}

/** Lo que hay que ver de un alumno para cobrarle, y nada más: es lo único de contabilidad que ve un cajero. */
@Injectable()
export class ParaCobrarLectura {
  constructor(
    private readonly db: DataSource,
    private readonly limite: LimiteDeRebaja,
  ) {}

  async buscar(texto: unknown) {
    const buscado = typeof texto === 'string' ? texto.trim().slice(0, 80) : '';
    if (buscado.length < 2) throw parametro('buscar', 'Escribe al menos dos letras del nombre o del código.');
    // Primero se eligen los veinte: la deuda se calcula solo de esos.
    return this.db.query(
      `SELECT x.id::text, x.nombre, x.codigo, x.activo, ${DEBE('x.id')}::numeric(12,2)::text AS debe,
              COALESCE((SELECT SUM(s.debe - contabilidad.fn_pagado_en_caja(s.id_declaracion, x.id)) FROM (${DEBE_SIN_CONFIRMAR('x.id')}) s), 0)::numeric(12,2)::text AS por_confirmar,
              contabilidad.fn_saldo_a_favor(x.id, ${HOY})::text AS a_favor
         FROM (SELECT e.id_persona AS id, ${nombreDe('a')} AS nombre, e.codigo_estudiante AS codigo, e.estado_registro IS NOT FALSE AS activo
                 FROM persona.persona_estudiante e JOIN persona.persona a USING (id_persona)
                WHERE ${EN_CAJA('e')}
                  -- En el orden en que se diga: «pérez juan» también es Juan Pérez.
                  AND NOT EXISTS (SELECT 1 FROM regexp_split_to_table(${sinTildes('$1')}, '[[:space:],]+') palabra
                                   WHERE strpos(${sinTildes(`CONCAT_WS(' ', ${nombreDe('a')}, e.codigo_estudiante)`)}, palabra) = 0)
                ORDER BY strpos(${sinTildes(nombreDe('a'))}, ${sinTildes('$1')}) = 1 DESC, 2, 1 LIMIT 20) x
        ORDER BY strpos(${sinTildes('x.nombre')}, ${sinTildes('$1')}) = 1 DESC, x.nombre, x.id`,
      [buscado],
    ) as Promise<Array<AlumnoEnCaja & { debe: string; por_confirmar: string; a_favor: string }>>;
  }

  async alumno(id: string) {
    const que = 'No se encontró al alumno.';
    const [alumno] = (await this.db.query(
      `SELECT e.id_persona::text AS id, ${nombreDe('a')} AS nombre, e.codigo_estudiante AS codigo, e.estado_registro IS NOT FALSE AS activo
         FROM persona.persona_estudiante e JOIN persona.persona a USING (id_persona)
        WHERE e.id_persona = $1 AND ${EN_CAJA('e')}`,
      [exigirId(id, que)],
    )) as AlumnoEnCaja[];
    if (!alumno) throw noEncontrado(que);
    const [filas, castigadas, [aFavor], clases, paquetes, porRevisar, cobertura, cobrado, sinConfirmar, previsto] =
      await Promise.all([
        this.db.query(
          `SELECT p.id_partida::text, ${DOCUMENTO('p.id_transaccion')} AS documento, COALESCE(k.concepto, ${CONCEPTO_EN_CAJA}) AS concepto, ${DESDE}::text AS fecha, ${HOY} - ${DESDE} AS dias,
                p.importe::numeric(12,2)::text AS total, p.aplicado::numeric(12,2)::text AS pagado, ${APLICADO}, ${LIBRE}::numeric(12,2)::text AS saldo,
                contabilidad.fn_apartado_partida(p.id_partida)::numeric(12,2)::text AS por_revisar,
                (contabilidad.fn_apartado_partida(p.id_partida) - ${REBAJA_POR_REVISAR('p.id_partida')})::numeric(12,2)::text AS por_revisar_pagado,
                ${REBAJA_POR_REVISAR('p.id_partida')}::numeric(12,2)::text AS por_revisar_rebajado
           FROM contabilidad.partida_abierta p ${DE_APLICADO} JOIN contabilidad.transaccion t USING (id_transaccion) ${DE_COBRO}
          WHERE p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.id_estudiante = $1 AND p.saldo > 0 ORDER BY 4, p.id_partida`,
          [id],
        ) as Promise<Pendiente[]>,
        this.db.query(
          `SELECT * FROM (SELECT g.id_castigo::text AS id, g.numero AS concepto, (g.importe - ${RECUPERADO} - contabilidad.fn_castigo_entregado(g.id_castigo))::numeric(12,2)::text AS saldo
           FROM contabilidad.castigo_deuda g WHERE g.id_estudiante = $1 AND g.estado = 'APROBADO') x WHERE x.saldo::numeric > 0 ORDER BY x.id::bigint`,
          [id],
        ) as Promise<unknown[]>,
        this.db.query(
          `SELECT total::text, (total - disponible)::numeric(12,2)::text AS reservado, disponible::text
           FROM (SELECT COALESCE(SUM(disponible), 0)::numeric(12,2) AS total, contabilidad.fn_saldo_a_favor($1, ${HOY}) AS disponible
                   FROM contabilidad.fn_partidas_a_favor($1)) x`,
          [id],
        ) as Promise<unknown[]>,
        this.db.query(
          `SELECT x.id_cita, x.fecha, x.hora, x.minutos, x.materia, x.tutor, x.precio_lista, x.precio, x.rebaja_por_autorizar, x.pagado FROM (
         SELECT c.inicio, c.id_cita::text, c.inicio::date::text AS fecha, (EXTRACT(EPOCH FROM c.fin - c.inicio) / 60)::int AS minutos, a.precio::text AS precio_lista,
                -- Treinta por venir y las treinta últimas que nadie cerró.
                ROW_NUMBER() OVER (PARTITION BY c.inicio < ${HOY} ORDER BY abs(EXTRACT(EPOCH FROM c.inicio - ${HOY})), c.id_cita) AS turno, to_char(c.inicio, 'HH24:MI') AS hora, m.nombre AS materia, ${nombreDe('pt')} AS tutor,
                (a.precio - COALESCE(a.descuento_monto, 0))::numeric(12,2)::text AS precio, a.descuento_por_autorizar::text AS rebaja_por_autorizar,
                COALESCE((SELECT SUM(v.importe) FROM contabilidad.v_anticipo_de_clase v WHERE v.id_cita = c.id_cita AND v.id_estudiante = $1), 0)::numeric(12,2)::text AS pagado
           FROM servicios_educativos.cita_estudiante a JOIN servicios_educativos.cita c USING (id_cita)
           LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
           LEFT JOIN persona.persona_tutor t ON t.id_tutor = c.id_tutor LEFT JOIN persona.persona pt ON pt.id_persona = t.id_persona
          WHERE a.id_estudiante = $1 AND a.estado <> 'RETIRADO' AND c.estado IN ('PROGRAMADA', 'EN_CURSO') AND c.estado_registro = 'Activo'
            AND a.precio > 0) x WHERE x.turno <= 30 ORDER BY x.inicio, x.id_cita::bigint`,
          [id],
        ) as Promise<Array<{ id_cita: string }>>,
        this.db.query(
          `SELECT q.id_paquete_alumno::text AS id, q.nombre, q.minutos - q.reservados - q.usados - q.vencidos AS minutos_libres, q.minutos AS minutos_totales, q.usados AS minutos_usados,
                q.reservados AS minutos_reservados, q.estado, q.estado <> 'VIGENTE' AS por_revisar, q.vence::text FROM contabilidad.paquete_alumno q
          WHERE q.id_estudiante = $1 AND ${COMPRADO('q')} AND COALESCE(q.vence, 'infinity') >= ${HOY}
            AND q.minutos > q.reservados + q.usados + q.vencidos ORDER BY q.vence NULLS LAST, q.id_paquete_alumno`,
          [id],
        ) as Promise<Array<{ id: string }>>,
        porRevisarDe(this.db, id),
        // Mira todas sus clases pendientes, no solo las que se muestran.
        coberturaDeClases(this.db, id),
        this.db.query(COBRADO_POR_REVISAR, [id]) as Promise<unknown[]>,
        porConfirmar(this.db, id),
        // Lo que solo ve contabilidad no sale aquí, mire quien mire.
        previstos(this.db, { alumno: id }, false),
      ]);
    const hoy = await hoyDe(this.db);
    const pendientes = [];
    for (const fila of filas) {
      const { permitida } = await this.limite.de(this.db, fila.id_partida, hoy);
      pendientes.push({ ...fila, rebaja_maxima: aImporte(Math.min(permitida, aCentavos(fila.saldo))) });
    }
    return {
      alumno,
      debe: aImporte(filas.reduce((suma, { saldo }) => suma + aCentavos(saldo), 0)),
      pendientes,
      por_confirmar: sinConfirmar,
      // Quedó debiendo en un cobro sin check: se ve, pero se paga cuando esté en los libros.
      debe_por_revisar: aImporte(porRevisar.reduce((suma, { debe }) => suma + aCentavos(debe), 0)),
      deudas_por_revisar: porRevisar,
      castigadas,
      saldo_a_favor: aFavor,
      cobrado_por_revisar: cobrado,
      clases: clases.map((clase) => ({ ...clase, ...cobertura.get(clase.id_cita) })),
      // `previsto`: qué quedaría a su favor si pasara las horas que le quedan. Nulo si no puede.
      paquetes_vigentes: paquetes.map((uno) => ({ ...uno, previsto: previsto.get(uno.id) ?? null })),
    };
  }
}
