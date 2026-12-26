import { Injectable } from '@nestjs/common';
import { regla } from '../agenda.errores';
import { aImporte, porcentajeDe, porTiempo } from '../dominio/dinero';
import type { Plan, Reglas } from '../dominio/tipos';
import type { AlumnoFila } from './citas.repository';
import type { Db } from './sesion-agenda.service';

export type PrecioAlumno = Pick<AlumnoFila, 'id_tarifa_clase' | 'precio_hora' | 'precio' | 'precio_si_falta'>;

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

  exigir(precio: PrecioAlumno | null, plan: Plan): PrecioAlumno {
    if (precio) return precio;
    throw regla(
      'TARIFA_NO_CONFIGURADA',
      'id_materia',
      `No hay una tarifa vigente para el ${plan.fecha}. Pide a administración que la registre antes de agendar.`,
    );
  }
}
