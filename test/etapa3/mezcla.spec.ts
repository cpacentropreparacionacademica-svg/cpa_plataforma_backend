import { crearEstudiante, cuentaPorCodigo, unico } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, crearCurso, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(240000);

const enPunto = (hora: number) => `${String(hora).padStart(2, '0')}:00`;

/** Dinero, agenda y permisos a la vez, sobre las mismas personas y las mismas horas. */
it('50 operaciones mezcladas: ningún 500, ningún interbloqueo y ningún registro doble', async () => {
  const s: Escenario = await crearEscenario('mezcla');
  try {
    const { e } = s;
    const [direccion, otro] = [await crearUsuario(e, ['DIRECCION']), await crearUsuario(e, [])];
    const [{ id_rol }] = await e.sql(`SELECT id_rol FROM seguridad.rol WHERE codigo = 'COORDINADOR_ACADEMICO'`);
    const [caja, ingreso] = [await cuentaPorCodigo(e, '1.1.01.001'), await cuentaPorCodigo(e, '4.1.01.001')];
    const alumnos = [...s.alumnos, String(await crearEstudiante(e)), String(await crearEstudiante(e))];
    const [{ id_periodo }] = await e.sql(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado)
       VALUES ('2027-03', 2027, 3, '2027-03-01', '2027-03-31', 'ABIERTO') RETURNING id_periodo`,
    );
    const [{ deadlocks: antes }] = await e.sql(
      `SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`,
    );
    const fila = (alumno: number, hora: number, datos: Fila = {}) => ({
      ...{ id_estudiante: alumnos[alumno % 6], id_tutor: s.tutorAna, id_aula: s.aula, id_materia_tree: s.materia },
      ...{ motivo_clase: 'APOYO', hora_ingreso: enPunto(hora), hora_salida: enPunto(hora + 1), monto_efectivo: 105 },
      ...datos,
    });

    for (let ronda = 0; ronda < 4; ronda += 1) {
      const dia = `2027-03-${String(8 + ronda).padStart(2, '0')}`;
      await s.reloj(`${LUNES}T08:00:00`);
      const cita = (hora: number, datos: Fila = {}) =>
        s.crear({
          fecha: dia,
          hora_inicio: enPunto(hora),
          hora_fin: enPunto(hora + 1),
          ...datos,
        });
      const [porIniciar, porMover, porCancelar] = [await cita(15), await cita(17), await cita(18)];
      const beto = { id_tutor: s.tutorBeto, id_aula: s.aula2 };
      const enCurso = await cita(14, { ...beto, alumnos: [s.alumnos[1]] });
      await s.reloj(`${dia}T14:50:00`);
      const como = (usuario: number) => ({ usuario, clave: clave() });
      // En la última también se cierra el mes: no puede haber ninguna en curso.
      const cierraMes = ronda === 3;
      if (!cierraMes) await e.ok('post', `tutor/citas/${enCurso.id_cita}/iniciar`, { version: 1 }, como(s.beto));
      const partes = (items: Fila[]) =>
        e.llamar('post', 'contabilidad/venta-clase/registrar-batch', { fecha: dia, items }, como(s.contador));
      const vendida = (await partes([fila(3, 7)])).body.data.registros[0];
      const curso = { id_curso_version: await crearCurso(e), ...beto, fecha: dia };
      const { id_clase_curso } = await e.ok(
        'post',
        'servicios_educativos/clase-curso',
        { ...curso, hora_inicio_real: '19:00', hora_fin_real: '20:00' },
        { usuario: s.administracion },
      );
      const citas = 'agenda/citas';
      const movimientos = [
        { id_cuenta: caja, debe: 10, haber: 0 },
        { id_cuenta: ingreso, debe: 0, haber: 10 },
      ];

      const operaciones: Array<(i: number) => PromiseLike<{ status: number; body: Fila }>> = [
        () => partes([fila(0, 9), fila(1, 10), fila(2, 11)]),
        () => partes([fila(2, 11), fila(1, 10), fila(0, 9)]),
        (i) =>
          e.llamar(
            'post',
            citas,
            s.cita({ fecha: dia, hora_inicio: '21:00', hora_fin: '22:00' }),
            como(i % 2 ? s.coordinacion : s.administracion),
          ),
        () =>
          e.llamar(
            'patch',
            `${citas}/${porMover.id_cita}`,
            { version: 1, cambios: { hora_inicio: '16:00', hora_fin: '17:00' } },
            como(s.coordinacion),
          ),
        () =>
          e.llamar(
            'post',
            `${citas}/${porCancelar.id_cita}/cancelar`,
            { version: 1, motivo: 'AVISO_ALUMNO' },
            como(s.coordinacion),
          ),
        () => e.llamar('post', `tutor/citas/${porIniciar.id_cita}/iniciar`, { version: 1 }, como(s.ana)),
        () =>
          e.llamar(
            'post',
            `tutor/citas/${enCurso.id_cita}/cerrar`,
            { version: 2, alumnos: [pago(s.alumnos[1], { efectivo: '70.00' })] },
            como(s.beto),
          ),
        () =>
          e.llamar(
            'post',
            `contabilidad/venta/${vendida.transaccion.id_transaccion}/anular`,
            { motivo: 'Se anotó mal', anular_clase: true },
            como(s.contador),
          ),
        () =>
          e.llamar(
            'patch',
            `servicios_educativos/clase-por-hora/${vendida.clase_por_hora.id_clase}`,
            { hora_salida: `${dia}T08:30:00` },
            como(s.coordinacion),
          ),
        () =>
          e.llamar(
            'patch',
            `servicios_educativos/clase-curso/${id_clase_curso}`,
            { hora_inicio_real: '18:00' },
            como(s.administracion),
          ),
        () =>
          e.llamar(
            'post',
            'agenda/bloqueos',
            { tipo: 'TUTOR', id_recurso: s.tutorAna, desde: `${dia}T12:00`, hasta: `${dia}T13:00`, motivo: 'Reunión' },
            como(s.coordinacion),
          ),
        () =>
          e.llamar(
            'post',
            'contabilidad/transaccion/con-movimientos',
            {
              transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: dia, glosa: unico('Ajuste') },
              movimientos,
            },
            como(s.contador),
          ),
        () =>
          e.llamar('patch', `seguridad/usuario-rol/${otro}/${id_rol}`, { estado_registro: 'Activo' }, como(direccion)),
        () => e.llamar('post', 'seguridad/usuario-rol', { id_persona: otro, id_rol }, como(direccion)),
        () => e.llamar('patch', `personas/tutor/${s.tutorAna}`, { pago_por_hora: 45 + ronda }, como(s.administracion)),
        () =>
          e.llamar(
            'post',
            `contabilidad/reportes/periodos/${id_periodo}/cerrar`,
            { motivo_pendientes: 'Se revisan luego' },
            como(s.contador),
          ),
        () => e.llamar('get', `agenda/agenda?desde=${dia}&hasta=${dia}`, undefined, { usuario: s.coordinacion }),
      ];
      const respuestas = await Promise.all(
        Array.from({ length: 50 }, (_, i) => operaciones[(i * 7) % operaciones.length](i).then((r) => ({ i, r }))),
      );
      expect(respuestas.filter(({ r }) => r.status >= 500)).toEqual([]);
      const iniciada = respuestas.find(({ r }) => r.status === 200 && r.body.data?.estado === 'EN_CURSO')?.r.body.data;
      if (iniciada) {
        await s.reloj(`${dia}T16:00:00`);
        const cierre = { version: iniciada.version, alumnos: [pago(s.alumnos[0], { efectivo: '70.00' })] };
        await e.ok('post', `tutor/citas/${iniciada.id_cita}/cerrar`, cierre, como(s.ana));
      }
      await e.sql(
        `UPDATE contabilidad.periodo_contable SET estado = 'REABIERTO', motivo_reapertura = 'Prueba',
        fecha_reapertura = now(), id_usuario_reapertura = $2 WHERE id_periodo = $1 AND estado = 'CERRADO'`,
        [id_periodo, direccion],
      );
    }

    await new Promise((seguir) => setTimeout(seguir, 1200));
    const [{ deadlocks }] = await e.sql(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`);
    expect(deadlocks).toBe(antes);
    const doble = await e.sql(
      `SELECT c.id_clase, o.origen, o.id_origen FROM servicios_educativos.clase_por_hora c
         JOIN servicios_educativos.agenda_ocupacion o ON o.periodo && tsrange(c.hora_llegada, COALESCE(c.hora_salida, c.hora_llegada + interval '1 minute'))
          AND (o.tipo, o.id_recurso) IN (('TUTOR', c.id_tutor), ('ALUMNO', c.id_estudiante))
        WHERE c.estado_operativo <> 'ANULADA' AND NOT EXISTS (SELECT 1 FROM servicios_educativos.cita x WHERE x.id_clase = c.id_clase)
       UNION ALL
       SELECT a.id_clase, 'CLASE', b.id_clase FROM servicios_educativos.clase_por_hora a
         JOIN servicios_educativos.clase_por_hora b ON a.id_tutor = b.id_tutor AND a.id_estudiante = b.id_estudiante AND a.id_clase < b.id_clase
          AND tsrange(a.hora_llegada, COALESCE(a.hora_salida, a.hora_llegada + interval '1 minute')) && tsrange(b.hora_llegada, COALESCE(b.hora_salida, b.hora_llegada + interval '1 minute'))
        WHERE a.estado_operativo <> 'ANULADA' AND b.estado_operativo <> 'ANULADA'`,
    );
    expect(doble).toEqual([]);
  } finally {
    await s.e.cerrar();
  }
});
