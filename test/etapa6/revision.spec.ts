import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { randomUUID } from 'crypto';
import { crearEscuela, crearEstudiante, crearProducto, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';

jest.setTimeout(240000);

let e: Entorno;
const usuarios: Record<string, number> = {};

beforeAll(async () => {
  e = await crearEntorno('registros_revision', { permisosReales: true });
  for (const rol of ['ADMINISTRACION', 'COORDINADOR_ACADEMICO', 'CONTADOR', 'ADMIN_GENERAL', 'DIRECCION']) {
    usuarios[rol] = await crearUsuario(e, [rol]);
  }
});
afterAll(() => e?.cerrar());

const enviar = (tarea: string, cuerpo: Fila, rol = 'ADMINISTRACION', clave: string = randomUUID()) =>
  e.llamar('post', `registros/${tarea}`, cuerpo, { usuario: usuarios[rol], clave });
const pedir = async (...envio: Parameters<typeof enviar>) => {
  const { status, body } = await enviar(...envio);
  return [status, body.error?.code, body.error?.field];
};
const contar = async (tabla: string, donde = 'true', valores: unknown[] = []) =>
  (await e.sql(`SELECT count(*)::int AS n FROM ${tabla} WHERE ${donde}`, valores))[0].n;
const estados = (envios: Array<{ status: number }>) => envios.map(({ status }) => status).sort();
const UNIVERSIDAD = { tipo: 'UNIVERSITARIO', carrera: 'Derecho' };
const alumno = (nombres: string, apellidos: string, mas: Fila = {}, responsables: Fila[] = []) => ({
  persona: { nombres, apellidos, ...mas },
  estudiante: UNIVERSIDAD,
  responsables,
});

describe('Personas repetidas', () => {
  it.each([
    ['nombre y apellido al revés', ['Abril', 'Cuéllar'], ['CUELLAR', 'abril']],
    ['un nombre de menos', ['Luis Alberto', 'Rocha Paz'], ['Luis', 'Rocha']],
    ['guion y espacios', ['María-José', 'Áñez'], ['Maria  Jose', 'Añez']],
  ])('dos personas la registran a la vez, %s: queda una', async (_caso, una, otra) => {
    const envios = await Promise.all([
      enviar('estudiante', alumno(una[0], una[1])),
      enviar('estudiante', alumno(otra[0], otra[1]), 'COORDINADOR_ACADEMICO'),
    ]);
    expect(estados(envios)).toEqual([201, 409]);
  });

  it('dos hermanos con el mismo teléfono y un padre con el nombre del hijo se registran', async () => {
    const telefono = '70011223';
    expect((await pedir('estudiante', alumno('Sofía', 'Téllez', { telefono })))[0]).toBe(201);
    expect((await pedir('estudiante', alumno('Mateo', 'Téllez', { telefono })))[0]).toBe(201);
    const padre = { nombres: 'Hugo', apellidos: 'Vargas', telefono: '70011224' };
    expect(await pedir('estudiante', alumno('Hugo', 'Vargas', {}, [padre]))).toEqual([
      409,
      'PERSONA_PARECIDA',
      'responsables.0.nombres',
    ]);
    const confirmado = [{ ...padre, es_otra_persona: true }];
    expect((await pedir('estudiante', alumno('Hugo', 'Vargas', {}, confirmado)))[0]).toBe(201);
  });

  it('pide un teléfono que se pueda marcar y una fecha de nacimiento que ya haya pasado', async () => {
    const mama = [{ nombres: 'Nora', apellidos: 'Salas', telefono: 'no tiene' }];
    expect(await pedir('estudiante', alumno('Iris', 'Salas', {}, mama))).toEqual([
      400,
      'DATO_OBLIGATORIO',
      'responsables.0.telefono',
    ]);
    const { status, body } = await enviar('estudiante', alumno('Iris', 'Salas', { fecha_nacimiento: '2090-01-01' }));
    expect([status, body.error.field]).toEqual([422, 'persona.fecha_nacimiento']);
  });

  it('en la lista para elegir, dos personas con el mismo nombre se distinguen por su código', async () => {
    const nombres = unico('Gemela');
    const opciones = async () =>
      (
        await e.llamar('get', `personas/selector?tipo=estudiante&search=${nombres}`, undefined, {
          usuario: usuarios.COORDINADOR_ACADEMICO,
        })
      ).body.data as Fila[];
    await enviar('estudiante', alumno(nombres, 'Ríos'));
    expect(Object.keys((await opciones())[0])).toEqual(['id', 'nombre']);
    await enviar('estudiante', alumno(nombres, 'Ríos', { es_otra_persona: true }));
    const codigos = (await opciones()).map(({ detalle }) => detalle);
    expect(codigos).toEqual([expect.stringMatching(/^EST-/), expect.stringMatching(/^EST-/)]);
    expect(new Set(codigos).size).toBe(2);
  });
});

describe('Acceso del tutor', () => {
  it('ignora roles y claves enviados; quien ya entra al sistema recibe una salida clara', async () => {
    const tutor = { tipo_estudiante_especialidad: 'UNIVERSITARIO' };
    const persona = { nombres: unico('Docente'), apellidos: 'Prueba' };
    const acceso = { nombre_usuario: unico('docente').toLowerCase(), roles: ['ADMIN_GENERAL'], es_super_usuario: true };
    const { status, body } = await enviar('tutor', { persona, tutor, acceso });
    expect(status).toBe(201);
    const roles = await e.sql(
      `SELECT r.codigo, u.es_super_usuario FROM persona.persona_usuario u
         JOIN seguridad.usuario_rol ur ON ur.id_persona = u.id_persona JOIN seguridad.rol r USING (id_rol)
        WHERE u.id_persona = $1`,
      [body.data.id_persona],
    );
    expect(roles).toEqual([{ codigo: 'TUTOR_DOCENTE', es_super_usuario: false }]);

    const conAcceso = await crearUsuario(e, ['CONTADOR']);
    const otro = { id_persona: conAcceso, tutor, acceso: { nombre_usuario: unico('otro').toLowerCase() } };
    expect(await pedir('tutor', otro)).toEqual([409, 'YA_TIENE_ACCESO', 'acceso.nombre_usuario']);
    expect(await contar('persona.persona_tutor', 'id_persona = $1', [conAcceso])).toBe(0);
  });
});

describe('Todo o nada', () => {
  it('sin clave de envío no se guarda: repetirlo duplicaría', async () => {
    const nombre = unico('Proveedor');
    const { status, body } = await e.llamar('post', 'registros/proveedor', { nombre }, { usuario: usuarios.DIRECCION });
    expect([status, body.error.field]).toEqual([400, 'Idempotency-Key']);
    expect(await contar('persona.proveedor', 'nombre_proveedor = $1', [nombre])).toBe(0);
  });

  it('si la conexión se corta a mitad no queda nada, y repetir el envío lo guarda una vez', async () => {
    const nombres = unico('Cortada');
    const datos = alumno(nombres, 'Prueba', {}, [
      { nombres: unico('Resp'), apellidos: 'Prueba', telefono: '70011225' },
    ]);
    const clave = randomUUID();
    const guardadas = () => contar('persona.persona', 'nombres = $1', [nombres]);
    const freno = e.db.createQueryRunner();
    await freno.connect();
    await freno.startTransaction();
    // El vínculo es lo último que se escribe: la persona y su ficha ya están hechas, sin confirmar.
    await freno.query(`LOCK TABLE persona.estudiante_padre IN ACCESS EXCLUSIVE MODE`);
    const cortado = Promise.resolve(enviar('estudiante', datos, 'ADMINISTRACION', clave));
    let corte = 0;
    for (let i = 0; i < 100 && !corte; i += 1) {
      await new Promise((seguir) => setTimeout(seguir, 50));
      // Dentro de una transacción la lista de actividad queda fija desde la primera lectura.
      await freno.query('SELECT pg_stat_clear_snapshot()');
      const filas = await freno.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%estudiante_padre%'`,
      );
      corte = (filas as unknown[]).length;
    }
    await freno.rollbackTransaction();
    await freno.release();
    expect(corte).toBe(1);
    expect((await cortado).status).toBeGreaterThanOrEqual(409);
    expect(await guardadas()).toBe(0);
    expect(estados(await Promise.all([1, 2].map(() => enviar('estudiante', datos, 'ADMINISTRACION', clave))))).toEqual([
      201, 201,
    ]);
    expect(await guardadas()).toBe(1);
  });
});

describe('Cursos', () => {
  const anio = new Date().getUTCFullYear() + 1;
  const curso = (cambios: Fila = {}): Fila => ({
    curso: { nombre: unico('Curso'), cupo: 2 },
    precio: '100',
    fecha_inicio: `${anio}-03-01`,
    fecha_fin: `${anio}-03-31`,
    horario: [{ dia: 'martes', desde: '08:00', hasta: '10:00' }],
    ...cambios,
  });

  it('dos personas abren el mismo grupo: queda uno, y otro de verdad solo pide un nombre', async () => {
    const { body } = await enviar('curso', curso({ horario: [{ dia: 'lunes', desde: '08:00', hasta: '09:00' }] }));
    const [{ id }] = await e.sql(
      `SELECT id_producto_educativo AS id FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [body.data.id_curso_version],
    );
    const mismo = curso({ curso: undefined, id_producto_educativo: id });
    const envios = await Promise.all([enviar('curso', mismo), enviar('curso', mismo, 'COORDINADOR_ACADEMICO')]);
    expect(estados(envios)).toEqual([201, 409]);
    expect(envios.find(({ status }) => status === 409)?.body.error.field).toBe('grupo');
    expect((await enviar('curso', { ...mismo, grupo: 'Aula grande' })).body.data.grupo).toBe('Aula grande');
  });

  it('no se abre sobre una clase por hora del tutor o del aula, ni con uno dado de baja', async () => {
    const escuela = await crearEscuela(e);
    const [{ martes }] = await e.sql(
      `SELECT min(d)::date::text AS martes FROM generate_series($1::date, $1::date + 6, interval '1 day') d WHERE extract(isodow FROM d) = 2`,
      [`${anio}-03-01`],
    );
    await e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora
         (id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, hora_salida, motivo, estado_operativo)
       VALUES ($1, $2, $3, $4, $5::date + time '09:30', $5::date + time '10:30', 'APOYO', 'CERRADA')`,
      [escuela.id_aula, await crearEstudiante(e), escuela.id_tutor, escuela.id_materia_tree, martes],
    );
    const { id_tutor, id_aula } = escuela;
    expect(await pedir('curso', curso({ id_tutor }))).toEqual([409, 'HORARIO_OCUPADO', 'id_tutor']);
    expect(await pedir('curso', curso({ id_aula }))).toEqual([409, 'HORARIO_OCUPADO', 'id_aula']);
    const antes = [{ dia: 'martes', desde: '08:00', hasta: '09:30' }];
    expect((await pedir('curso', curso({ id_tutor, id_aula, horario: antes })))[0]).toBe(201);
    await e.sql(`UPDATE persona.persona_tutor SET estado_registro = false WHERE id_tutor = $1`, [id_tutor]);
    await e.sql(`UPDATE infraestructura.espacio SET estado_registro = 'Inactivo' WHERE id_espacio = $1`, [id_aula]);
    const viernes = [{ dia: 'viernes', desde: '08:00', hasta: '09:00' }];
    for (const [campo, usa] of Object.entries({ id_tutor, id_aula })) {
      expect(await pedir('curso', curso({ [campo]: usa, horario: viernes }))).toEqual([
        422,
        'REFERENCIA_INEXISTENTE',
        campo,
      ]);
    }
  });

  it('puede cruzar de año, con 29 de febrero; un año mal tecleado se avisa', async () => {
    const bisiesto = Math.ceil((anio + 1) / 4) * 4;
    const cruza = curso({ fecha_inicio: `${anio}-12-20`, fecha_fin: `${anio + 1}-01-20` });
    const { data } = (await enviar('curso', cruza)).body;
    expect([data.grupo, data.primera.slice(0, 4), data.ultima.slice(0, 4)]).toEqual([
      `Diciembre ${anio}`,
      String(anio),
      String(anio + 1),
    ]);
    for (const fecha of [`${bisiesto + 40}-02-29`, '1996-02-29']) {
      const { status, body } = await enviar('curso', curso({ fecha_inicio: fecha }));
      expect([status, body.error.field]).toEqual([422, 'fecha_inicio']);
    }
  });

  it('un curso retirado del catálogo no admite matrículas', async () => {
    const { id_curso_version } = (await enviar('curso', curso())).body.data;
    await e.sql(
      `UPDATE servicios_educativos.producto_educativo SET estado_registro = false WHERE id_producto_educativo =
         (SELECT id_producto_educativo FROM servicios_educativos.curso_version WHERE id_curso_version = $1)`,
      [id_curso_version],
    );
    expect(await pedir('matricula', { id_curso_version, id_estudiante: await crearEstudiante(e) })).toEqual([
      422,
      'REFERENCIA_INEXISTENTE',
      'id_curso_version',
    ]);
  });
});

describe('Compras, deudas y sueldos anotados por dos personas', () => {
  it.each([true, false])('la misma compra (por lotes: %s): la segunda se avisa y se puede confirmar', async (lotes) => {
    const id_bien = await crearProducto(e, {
      controla_inventario_loteable: lotes,
      controla_inventario_no_loteable: !lotes,
    });
    const compra = { destino: 'VENTA', id_bien, cantidad: 3, costo_total: '10', efectivo: '10' };
    const envios = await Promise.all([enviar('compra', compra), enviar('compra', compra, 'DIRECCION')]);
    expect(estados(envios)).toEqual([201, 409]);
    expect(envios.find(({ status }) => status === 409)?.body.error.field).toBe('es_otra');
    expect((await enviar('compra', { ...compra, es_otra: true })).body.data.existencias).toBe('6');
  });

  it('se puede seguir comprando aunque se haya borrado un ingreso, y un costo imposible no entra', async () => {
    const id_bien = await crearProducto(e);
    const compra = (costo_total: string) => ({
      destino: 'VENTA',
      id_bien,
      cantidad: 1,
      costo_total,
      efectivo: costo_total,
    });
    // Ingresos de antes, sin asiento: los de ahora no se pueden borrar.
    await e.sql(
      `INSERT INTO inventario.bien_lote (id_bien, lote_codigo, fecha_compra, cantidad_compra, costo_compra_unitario)
       SELECT $1, to_char($2::date, 'YYYYMMDD') || '-' || n, $2, 1, 10 + n FROM generate_series(1, 2) n`,
      [id_bien, hoyLaPaz()],
    );
    await e.sql(
      `DELETE FROM inventario.bien_lote WHERE id_lote = (SELECT min(id_lote) FROM inventario.bien_lote WHERE id_bien = $1)`,
      [id_bien],
    );
    expect((await pedir('compra', compra('15')))[0]).toBe(201);
    expect(await pedir('compra', compra('99999999999999'))).toEqual([400, 'DATO_INVALIDO', 'costo_total']);
  });

  it('una cuota que sí se guardó y se reenvía después de recargar no se registra otra vez', async () => {
    const { id_proveedor } = (await enviar('proveedor', { nombre: unico('Banco') })).body.data;
    const deuda = { motivo: 'PRESTAMO', medio: 'BANCO', id_proveedor, monto: '1000', plazo_meses: 10 };
    const { id_deuda } = (await enviar('deuda', deuda, 'CONTADOR')).body.data;
    const clave = randomUUID();
    const pagar = (cuotas_vistas: number, capital = '100') =>
      enviar(`deuda/${id_deuda}/cuota`, { capital, medio: 'BANCO', cuotas_vistas }, 'CONTADOR', clave);
    const primera = await pagar(0);
    expect(primera.status).toBe(201);
    const otra = await pagar(1);
    expect([otra.status, otra.body.data]).toEqual([201, primera.body.data]);
    expect((await pagar(1, '200')).body.error.code).toBe('IDEMPOTENCIA_CONTENIDO_DISTINTO');
    const [{ cuotas }] = await e.sql(`SELECT cuotas FROM deuda.v_deuda_saldo WHERE id_deuda = $1`, [id_deuda]);
    expect(Number(cuotas)).toBe(1);
  });

  it('la misma deuda y la misma cuota se avisan; ninguna cuota es de antes de la deuda', async () => {
    const { id_proveedor } = (await enviar('proveedor', { nombre: unico('Banco') })).body.data;
    const deuda = { motivo: 'PRESTAMO', medio: 'BANCO', id_proveedor, monto: '1000', plazo_meses: 10 };
    const envios = await Promise.all([enviar('deuda', deuda, 'CONTADOR'), enviar('deuda', deuda, 'ADMIN_GENERAL')]);
    expect(estados(envios)).toEqual([201, 409]);
    const { id_deuda } = envios.filter(({ status }) => status === 201)[0].body.data;
    const cuota = { capital: '100', medio: 'BANCO', cuotas_vistas: 0 };
    const cuotas = await Promise.all(
      ['CONTADOR', 'ADMIN_GENERAL'].map((rol) => enviar(`deuda/${id_deuda}/cuota`, cuota, rol)),
    );
    expect(estados(cuotas)).toEqual([201, 409]);
    expect(cuotas.find(({ status }) => status === 409)?.body.error.code).toBe('DEUDA_CAMBIO');
    const vieja = { capital: '100', medio: 'BANCO', fecha_pago: '2020-01-01' };
    expect(await pedir(`deuda/${id_deuda}/cuota`, vieja, 'CONTADOR')).toEqual([422, 'ANTES_DE_APERTURA', 'fecha_pago']);
  });

  it('el mismo sueldo: el segundo se entera antes de pagar', async () => {
    const [{ id_posicion }] = await e.sql(`SELECT id_posicion FROM administracion.posicion ORDER BY 1 LIMIT 1`);
    const { id_empleado } = (
      await enviar('personal', {
        persona: { nombres: unico('Pagado'), apellidos: 'Prueba' },
        empleado: {},
        sueldo: { id_posicion, monto: '2500.50' },
      })
    ).body.data;
    const sueldo = {
      id_empleado: Number(id_empleado),
      anio: 2026,
      mes: 11,
      medio_pago: 'EFECTIVO',
      haber_basico_pagado: '2500.50',
    };
    const pagar = (rol: string, pagos_vistos: number, clave: string = randomUUID()) =>
      e.llamar(
        'post',
        'administracion/empleado-registro-pago/registrar',
        { ...sueldo, pagos_vistos },
        { usuario: usuarios[rol], clave },
      );
    const envios = await Promise.all([pagar('CONTADOR', 0), pagar('ADMIN_GENERAL', 0)]);
    expect(estados(envios)).toEqual([201, 409]);
    expect(envios.find(({ status }) => status === 409)?.body.error.code).toBe('PAGOS_CAMBIARON');
    const envio = randomUUID();
    const primero = await pagar('CONTADOR', 1, envio);
    expect(primero.status).toBe(201);
    // No llegó la respuesta, recargó y ya ve ese pago: es el mismo envío y no se paga otra vez.
    const repetido = await pagar('CONTADOR', 2, envio);
    expect([repetido.status, repetido.body.data.pago.id_pago]).toEqual([201, primero.body.data.pago.id_pago]);
    const [{ pagos }] = await e.sql(
      `SELECT COUNT(*)::int AS pagos FROM administracion.empleado_registro_pago WHERE id_empleado = $1`,
      [id_empleado],
    );
    expect(pagos).toBe(2);
  });
});
