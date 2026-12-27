import { crearEstudiante } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { clave, crearAula, crearCurso, crearEscenario, LUNES, pago } from './agenda';

const UNA_HORA = { efectivo: '70.00' };

jest.setTimeout(240000);

/** Las reglas que impiden registrar dos veces no deben estorbar un día normal de trabajo. */
it('un día completo con dos tutores, seis alumnos, un grupo y un curso: nada legítimo se rechaza', async () => {
  const s = await crearEscenario('jornada');
  try {
    const { e } = s;
    const alumnos = [...s.alumnos, String(await crearEstudiante(e)), String(await crearEstudiante(e))];
    const [a, b, c, d, f, g] = alumnos;
    await e.sql(
      `INSERT INTO servicios_educativos.tutor_estudiante (id_tutor, id_estudiante, vigente_desde)
       SELECT t, x, '2020-01-01' FROM unnest($1::bigint[]) t CROSS JOIN unnest($2::bigint[]) x`,
      [
        [s.tutorAna, s.tutorBeto],
        [f, g],
      ],
    );
    const [{ id_edificio }] = await e.sql(`SELECT id_edificio FROM infraestructura.edificio LIMIT 1`);
    const aula3 = await crearAula(e, id_edificio, 'Aula 3');
    const beto = { id_tutor: s.tutorBeto, id_aula: s.aula2 };

    /** Todo paso debe salir bien: `ok` lanza si no. */
    const tutor = (cita: Fila, ruta: string, cuerpo: Fila = {}, usuario = s.ana) =>
      e.ok('post', `tutor/citas/${cita.id_cita}/${ruta}`, cuerpo, { usuario, clave: clave() });
    const coordinacion = (cita: Fila, ruta: string, cuerpo: Fila) =>
      e.ok(
        'post',
        `agenda/citas/${cita.id_cita}/${ruta}`,
        { ...cuerpo, motivo_en_lugar: 'No tiene señal' },
        { usuario: s.coordinacion, clave: clave() },
      );
    const parte = (fecha: string, ...filas: Array<[string, string, string, Fila?]>) =>
      e.ok(
        'post',
        'contabilidad/venta-clase/registrar-batch',
        {
          fecha,
          items: filas.map(([id_estudiante, hora_ingreso, hora_salida, datos]) => ({
            ...{ id_estudiante, hora_ingreso, hora_salida, id_tutor: s.tutorAna, id_aula: s.aula },
            ...{ id_materia_tree: s.materia, motivo_clase: 'APOYO', precio_unitario: 70, efectivo: 70, ...datos },
          })),
        },
        { usuario: s.contador, clave: clave() },
      );
    const porHora = (datos: Fila) =>
      e.ok(
        'post',
        'servicios_educativos/clase-por-hora',
        { id_materia_tree: s.materia, motivo: 'APOYO', id_tutor: s.tutorAna, id_aula: s.aula, ...datos },
        { usuario: s.coordinacion },
      );
    const curso = (datos: Fila) =>
      e.ok('post', 'servicios_educativos/clase-curso', datos, { usuario: s.administracion });
    const cita = (alumnosDe: string[], hora_inicio: string, hora_fin: string, datos: Fila = {}) =>
      s.crear({ alumnos: alumnosDe, hora_inicio, hora_fin, ...datos });

    // El contador anota un viernes anterior sin citas: un grupo, clases seguidas y dos tutores a la vez.
    const viernes = await parte(
      '2027-02-26',
      ...([a, b].map((id) => [id, '09:00', '10:00']) as Array<[string, string, string]>),
      [c, '09:00', '10:30'],
      [a, '10:30', '11:30'],
      [d, '09:00', '10:00', { id_tutor: s.tutorBeto }],
      [d, '20:45', '22:45', { id_tutor: s.tutorBeto }],
    );
    expect(viernes.count).toBe(6);

    // Temprano queda abierta una clase suelta por la pantalla antigua, y coordinación arma el día.
    const { id_clase: suelta } = await porHora({
      ...{ ...beto, id_estudiante: g, hora_llegada: `${LUNES}T07:10:00`, estado_operativo: 'ABIERTA' },
    });
    const ana1 = await cita([a], '08:15', '09:15');
    const grupo = await cita([b, c, d], '09:15', '10:45');
    const ana3 = await cita([a], '10:45', '11:45');
    const beto1 = await cita([f], '08:15', '09:15', beto);
    const ausente = await cita([g], '09:15', '10:15', beto);
    const { id_tutor: _, ...propia } = s.cita({ alumnos: [f, g], hora_inicio: '15:00', hora_fin: '16:00' });
    const tarde = (await e.ok('post', 'tutor/citas', propia, { usuario: s.ana })).citas[0];
    const version = await crearCurso(e);
    for (const id_estudiante of [a, b]) {
      const inscripcion = { id_curso_version: version, id_estudiante };
      await e.ok('post', 'servicios_educativos/inscripcion-curso', inscripcion, { usuario: s.administracion });
    }
    const delCurso = { id_curso_version: version, id_tutor: s.tutorBeto, id_aula: aula3, fecha: LUNES };
    const clase = await curso({ ...delCurso, hora_inicio_real: '16:00', hora_fin_real: '18:00' });
    await curso({ ...delCurso, hora_inicio_real: '18:00', hora_fin_real: '19:00' });

    await s.reloj(`${LUNES}T08:10:00`);
    await e.ok(
      'patch',
      `servicios_educativos/clase-por-hora/${suelta}`,
      { estado_operativo: 'CERRADA', hora_salida: `${LUNES}T08:10:00` },
      { usuario: s.coordinacion },
    );
    await tutor(ana1, 'iniciar', { version: 1 });
    await tutor(beto1, 'iniciar', { version: 1 }, s.beto);
    // Ana se pasa cinco minutos y en el mismo instante empieza con el grupo.
    await s.reloj(`${LUNES}T09:20:00`);
    await tutor(ana1, 'cerrar', { version: 2, alumnos: [pago(a, UNA_HORA)] });
    await tutor(grupo, 'iniciar', { version: 1 });
    const { id_cierre } = await tutor(beto1, 'cierre', {}, s.beto);
    await s.reloj(`${LUNES}T09:31:00`);
    const cerrada = await tutor(beto1, 'cerrar', { version: 2, id_cierre, alumnos: [pago(f, UNA_HORA)] }, s.beto);
    // Su siguiente era a las 09:15: se propone la hora programada.
    expect(cerrada.hora_fin_real).toBe(`${LUNES}T09:15:00`);
    await tutor(ausente, 'nadie-vino', { version: 1 }, s.beto);
    // El grupo termina antes, faltó uno, y la siguiente empieza antes de su hora.
    await s.reloj(`${LUNES}T10:35:00`);
    const falta = { id: d, falta: true, debe: '52.50' };
    await tutor(grupo, 'cerrar', { version: 2, alumnos: [pago(b), pago(c), falta] });
    await tutor(ana3, 'iniciar', { version: 1 });
    await s.reloj(`${LUNES}T11:50:00`);
    await tutor(ana3, 'cerrar', { version: 2, alumnos: [pago(a, UNA_HORA)] });

    const cambios = { hora_inicio: '14:30', hora_fin: '15:30' };
    const { operacion } = await e.ok(
      'patch',
      `tutor/citas/${tarde.id_cita}`,
      { version: 1, cambios },
      { usuario: s.ana },
    );
    await e.ok('post', `tutor/operaciones/${operacion.id}/deshacer`, undefined, { usuario: s.ana });
    await s.reloj(`${LUNES}T15:10:00`);
    await coordinacion(tarde, 'iniciar', { version: 3 });
    const ruta = `servicios_educativos/clase-curso/${clase.id_clase_curso}`;
    await e.ok('patch', ruta, { estado: 'Dictada' }, { usuario: s.administracion });
    for (const [id_estudiante, estado_asistencia] of [
      [a, 'Asistió'],
      [b, 'Falta'],
    ]) {
      const asistencia = { id_clase_curso: clase.id_clase_curso, id_estudiante, estado_asistencia };
      await e.ok('post', 'servicios_educativos/asistencia-clase-curso', asistencia, { usuario: s.administracion });
    }
    await s.reloj(`${LUNES}T16:05:00`);
    await coordinacion(tarde, 'cerrar', { version: 4, alumnos: [pago(f, UNA_HORA), pago(g, UNA_HORA)] });

    // Una clase suelta en un hueco: el parte de la noche cobra esa y agrega otra más.
    const { id_clase } = await porHora({
      ...{ id_estudiante: d, hora_llegada: `${LUNES}T12:00:00`, hora_salida: `${LUNES}T13:00:00` },
      estado_operativo: 'CERRADA',
    });
    const noche = await parte(LUNES, [d, '12:00', '13:00'], [d, '19:00', '20:00', { id_tutor: s.tutorBeto }]);
    expect(noche.registros[0].clase_por_hora.id_clase).toBe(id_clase);

    // Ana: 4 del viernes, 4 citas dictadas y la suelta. Beto: 2 del viernes, la temprana, una cita, la de la noche,
    // el cargo por el alumno que no vino y su sesión de curso.
    const porPagar = await e.sql(
      `SELECT id_tutor::text, count(*)::int AS n FROM contabilidad.v_pendientes_pago_tutor GROUP BY 1 ORDER BY 1`,
    );
    expect(porPagar).toEqual([
      { id_tutor: s.tutorAna, n: 9 },
      { id_tutor: s.tutorBeto, n: 7 },
    ]);
  } finally {
    await s.e.cerrar();
  }
});
