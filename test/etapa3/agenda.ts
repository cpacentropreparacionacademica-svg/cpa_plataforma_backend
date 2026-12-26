import { crearEscuela, crearEstudiante, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from '../etapa2/personas';

/** Lunes. La hora de la agenda se fija para probar plazos sin esperar. */
export const LUNES = '2027-03-01';

export interface Escenario {
  e: Entorno;
  /** Personas con sesión. */
  ana: number;
  beto: number;
  coordinacion: number;
  administracion: number;
  contador: number;
  /** Fichas y referencias, como texto: así viajan por la API. */
  tutorAna: string;
  tutorBeto: string;
  aula: string;
  aula2: string;
  materia: string;
  alumnos: string[];
  reloj(momento: string): Promise<void>;
  cita(datos?: Fila): Fila;
  crear(datos?: Fila, usuario?: number): Promise<Fila>;
}

export async function ponerReloj(e: Entorno, momento: string | null): Promise<void> {
  const ahora = momento
    ? `'${momento}'::timestamp`
    : `date_trunc('second', clock_timestamp() AT TIME ZONE 'America/La_Paz')`;
  await e.sql(`CREATE OR REPLACE FUNCTION servicios_educativos.fn_agenda_ahora()
    RETURNS timestamp LANGUAGE sql VOLATILE SET search_path = pg_catalog AS $fn$ SELECT ${ahora} $fn$`);
}

export const crearAula = async (e: Entorno, idEdificio: number, nombre: string): Promise<string> => {
  const [aula] = await e.sql(
    `INSERT INTO infraestructura.espacio (id_edificio, tipo, tipo_aula, nombre) VALUES ($1, 'AULA', 'TEORIA', $2) RETURNING id_espacio`,
    [idEdificio, nombre],
  );
  return String(aula.id_espacio);
};

export async function crearEscenario(nombre: string): Promise<Escenario> {
  const e = await crearEntorno(nombre, { permisosReales: true });
  const escuela = await crearEscuela(e);
  const ana = await crearUsuario(e, ['TUTOR_DOCENTE']);
  const beto = await crearUsuario(e, ['TUTOR_DOCENTE']);
  const [materia] = await e.sql(
    `SELECT id_tree FROM servicios_educativos.materia_tree WHERE tema = 'General' ORDER BY nombre LIMIT 1`,
  );
  const alumnos = await Promise.all([1, 2, 3, 4].map(async () => String(await crearEstudiante(e))));
  const s: Escenario = {
    e,
    ana,
    beto,
    coordinacion: await crearUsuario(e, ['COORDINADOR_ACADEMICO']),
    administracion: await crearUsuario(e, ['ADMINISTRACION']),
    contador: await crearUsuario(e, ['CONTADOR']),
    tutorAna: String(await crearFichaTutor(e, ana)),
    tutorBeto: String(await crearFichaTutor(e, beto)),
    aula: String(escuela.id_aula),
    aula2: await crearAula(e, escuela.id_edificio, 'Aula 2'),
    materia: String(materia.id_tree),
    alumnos,
    reloj: (momento) => ponerReloj(e, momento),
    cita: (datos = {}) => ({
      id_tutor: s.tutorAna,
      id_materia: s.materia,
      id_aula: s.aula,
      motivo: 'APOYO',
      alumnos: [alumnos[0]],
      fecha: LUNES,
      hora_inicio: '15:00',
      hora_fin: '16:30',
      ...datos,
    }),
    crear: async (datos, usuario) => {
      const creada = await e.ok('post', 'agenda/citas', s.cita(datos), { usuario: usuario ?? s.coordinacion });
      return creada.citas[0];
    },
  };
  // Ana y Beto atienden a todos: así también pueden agendarlos por su cuenta.
  await e.sql(
    `INSERT INTO servicios_educativos.tutor_estudiante (id_tutor, id_estudiante, vigente_desde)
     SELECT t, a, '2020-01-01' FROM unnest($1::bigint[]) t CROSS JOIN unnest($2::bigint[]) a`,
    [[s.tutorAna, s.tutorBeto], alumnos],
  );
  await e.sql(`INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde) VALUES (70, '2020-01-01')`);
  await s.reloj(`${LUNES}T08:00:00`);
  return s;
}

type Consultable = Pick<Entorno, 'sql'>;

export async function crearCurso(e: Consultable, idHorario: number | null = null): Promise<string> {
  const [producto] = await e.sql(
    `INSERT INTO servicios_educativos.producto_educativo (nombre, tipo_producto) VALUES ('Curso', 'CURSO') RETURNING id_producto_educativo`,
  );
  const [version] = await e.sql(
    `INSERT INTO servicios_educativos.curso_version (id_producto_educativo, nombre_version, id_horario)
     VALUES ($1, 'Curso A', $2) RETURNING id_curso_version`,
    [producto.id_producto_educativo, idHorario],
  );
  return String(version.id_curso_version);
}

export const clave = () => unico('clave-de-prueba');

/** Lo declarado cuando el alumno paga lo suyo en efectivo. */
export const pago = (id: string, datos: Fila = {}) => ({ id, falta: false, efectivo: '105.00', ...datos });

/** Cuántas filas de cada recurso ocupan la agenda por una cita. */
export const ocupacionDe = async (e: Entorno, idCita: string): Promise<number> =>
  Number(
    (
      await e.sql(
        `SELECT COUNT(*) AS n FROM servicios_educativos.agenda_ocupacion WHERE origen = 'CITA' AND id_origen = $1`,
        [idCita],
      )
    )[0].n,
  );

/** El contador actúa sobre la última versión de lo declarado en esa clase. */
export async function comoContador(
  { e, contador }: Escenario,
  idCita: string,
  paso: 'observar' | 'confirmar' | 'devolver',
  cuerpo: Fila,
) {
  const [{ id, version_fila }] = await e.sql(
    `SELECT id_declaracion AS id, version_registro AS version_fila FROM contabilidad.declaracion_cobro WHERE id_cita = $1`,
    [idCita],
  );
  return e.ok(
    'post',
    `contabilidad/declaraciones/${id}/${paso}`,
    paso === 'devolver' ? cuerpo : { version_fila, ...cuerpo },
    { usuario: contador, clave: clave() },
  );
}
