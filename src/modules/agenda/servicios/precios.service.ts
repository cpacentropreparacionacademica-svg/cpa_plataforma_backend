import { Injectable } from '@nestjs/common';
import { regla } from '../agenda.errores';
import { aImporte, porcentajeDe, porTiempo } from '../dominio/dinero';
import type { Plan, Reglas } from '../dominio/tipos';
import type { MismaMateria, Movimiento } from './cita-plan';
import type { AlumnoFila } from './citas.repository';
import type { Db } from './sesion-agenda.service';

export type PrecioAlumno = Pick<AlumnoFila, 'id_tarifa_clase' | 'precio_hora' | 'precio' | 'precio_si_falta'>;

type PlanPagado = Pick<Plan, 'idTutor' | 'fecha'>;

const llave = (plan: Plan, alumno: string | null) => `${plan.fecha}/${plan.idTutor}/${plan.idMateria}/${alumno}`;

@Injectable()
export class PreciosService {
  /**
   * Precio de cada alumno por el tiempo PROGRAMADO, con la tarifa vigente en la fecha de la
   * clase. Se guarda en la cita: cambiar la tarifa después no la toca.
   */
  async calcular(db: Db, planes: Plan[], reglas: Map<string, Reglas>) {
    const pedidas = new Map<string, { plan: Plan; alumno: string | null }>();
    for (const plan of planes) {
      for (const alumno of plan.alumnos.length ? plan.alumnos : [null])
        pedidas.set(llave(plan, alumno), { plan, alumno });
    }
    const lista = [...pedidas];
    const filas = (await db.query(
      `SELECT x.llave, t.id_tarifa_clase::text, t.precio_hora::text
         FROM jsonb_to_recordset($1::jsonb) AS x(llave text, materia bigint, tutor bigint, alumno bigint, fecha date)
         LEFT JOIN LATERAL servicios_educativos.fn_tarifa_clase(x.materia, x.tutor, x.alumno, x.fecha) t ON true`,
      [
        JSON.stringify(
          lista.map(([clave, { plan, alumno }]) => ({
            llave: clave,
            materia: plan.idMateria,
            tutor: plan.idTutor,
            alumno,
            fecha: plan.fecha,
          })),
        ),
      ],
    )) as Array<{ llave: string; id_tarifa_clase: string | null; precio_hora: string | null }>;
    const tarifas = new Map(filas.map((fila) => [fila.llave, fila]));

    return (plan: Plan, alumno: string | null): PrecioAlumno | null => {
      const tarifa = tarifas.get(llave(plan, alumno));
      if (!tarifa?.precio_hora) return null;
      const precio = porTiempo(tarifa.precio_hora, plan.fin - plan.inicio);
      return {
        id_tarifa_clase: tarifa.id_tarifa_clase,
        precio_hora: tarifa.precio_hora,
        precio: aImporte(precio),
        precio_si_falta: aImporte(porcentajeDe(precio, (reglas.get(plan.fecha) as Reglas).porcentaje_cobro_tardio)),
      };
    };
  }

  /** El precio es de la materia: cambiar solo el tema no lo vuelve a calcular. */
  async mismaMateria(db: Db, pasos: Movimiento[]): Promise<MismaMateria> {
    const ids = pasos.flatMap(({ previo: { idMateria: a }, plan: { idMateria: b } }) => (a === b ? [] : [a, b]));
    const filas = ids.length
      ? ((await db.query(
          `SELECT id_tree::text AS id, nombre FROM servicios_educativos.materia_tree WHERE id_tree = ANY ($1::bigint[])`,
          [[...new Set(ids)]],
        )) as Array<{ id: string; nombre: string }>)
      : [];
    const nombres = new Map(filas.map(({ id, nombre }) => [id, nombre]));
    return (a, b) => a === b || (nombres.has(a) && nombres.get(a) === nombres.get(b));
  }

  /**
   * Pago por hora del tutor en la fecha de cada clase: el suyo o, si no tiene, el general. Como el
   * precio, se guarda en la cita y cambiarlo después no la toca.
   */
  async pagos(db: Db, planes: PlanPagado[]): Promise<(plan: PlanPagado) => string> {
    const filas = (await db.query(
      `SELECT DISTINCT x.tutor::text, x.fecha::text, p.pago_hora::text
         FROM unnest($1::bigint[], $2::date[]) AS x(tutor, fecha)
        CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(x.tutor, x.fecha) p`,
      [planes.map(({ idTutor }) => idTutor), planes.map(({ fecha }) => fecha)],
    )) as Array<{ tutor: string; fecha: string; pago_hora: string | null }>;
    const pagos = new Map(filas.map(({ tutor, fecha, pago_hora }) => [`${tutor}/${fecha}`, pago_hora]));
    return ({ idTutor, fecha }) => {
      const pago = pagos.get(`${idTutor}/${fecha}`);
      if (pago) return pago;
      throw regla('TARIFA_NO_CONFIGURADA', 'id_tutor', `No hay un pago vigente para ese tutor el ${fecha}.`);
    };
  }

  exigir(precio: PrecioAlumno | null, plan: Plan): PrecioAlumno {
    if (precio) return precio;
    throw regla(
      'TARIFA_NO_CONFIGURADA',
      'id_materia',
      `No hay una tarifa vigente para el ${plan.fecha}. Pide a administración que la registre antes de agendar.`,
    );
  }
}
