import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';
import { toHttpDatabaseException } from '../../src/common/utils/database-error.util';
import { crearEscuela, crearEstudiante, crearProducto, cuentaPorCodigo } from './datos';
import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(180000);

/** Lo que una persona nunca debe leer: rutas, SQL, `esquema.tabla` y nombres con guion bajo. */
const TECNICO =
  /\/api\/|\b(GET|POST|PUT|PATCH|DELETE) \/|::|\b(SELECT|INSERT INTO|UPDATE)\b|\b[a-z]+_[a-z_]+\b|\b(contabilidad|persona|inventario|seguridad)\.[a-z]/;

const FUENTES = path.resolve(__dirname, '../../src');

function* archivos(carpeta: string): Generator<string> {
  for (const entrada of readdirSync(carpeta, { withFileTypes: true })) {
    const ruta = path.join(carpeta, entrada.name);
    if (entrada.isDirectory()) yield* archivos(ruta);
    else if (ruta.endsWith('.ts') && !ruta.endsWith('.spec.ts')) yield ruta;
  }
}

/** Texto fijo de una cadena o plantilla, sin lo que se interpola. */
function textoFijo(nodo: ts.Node): string | undefined {
  if (ts.isStringLiteral(nodo) || ts.isNoSubstitutionTemplateLiteral(nodo)) return nodo.text;
  if (!ts.isTemplateExpression(nodo)) return undefined;
  return [nodo.head.text, ...nodo.templateSpans.map((tramo) => tramo.literal.text)].join('…');
}

it('ningún mensaje escrito en el código nombra rutas, SQL ni tablas', () => {
  const malos: string[] = [];
  let leidos = 0;
  for (const archivo of archivos(FUENTES)) {
    const fuente = ts.createSourceFile(archivo, readFileSync(archivo, 'utf8'), ts.ScriptTarget.Latest, true);
    const revisar = (nodo: ts.Node, enMensaje: boolean) => {
      const abre =
        (ts.isNewExpression(nodo) && /Exception$|^ErrorNegocio$/.test(nodo.expression.getText())) ||
        (ts.isPropertyAssignment(nodo) && ['message', 'mensaje'].includes(nodo.name.getText()));
      const cierra = ts.isPropertyAssignment(nodo) && ['field', 'fields', 'code'].includes(nodo.name.getText());
      const dentro = (enMensaje || abre) && !cierra;
      const texto = dentro ? textoFijo(nodo) : undefined;
      if (texto && / /.test(texto)) {
        leidos += 1;
        // Solo existe en el entorno de pruebas.
        if (TECNICO.test(texto) && !texto.startsWith('Smoke dry-run'))
          malos.push(`${path.basename(archivo)}: ${texto}`);
      }
      ts.forEachChild(nodo, (hijo) => revisar(hijo, dentro));
    };
    revisar(fuente, false);
  }
  expect(leidos).toBeGreaterThan(150);
  expect(malos).toEqual([]);
});

it.each([
  [`Key (entidad_tipo, COALESCE(id_persona_tutor, '-1'::integer::bigint), id_cuenta)=(A, -1, 3) already exists.`, 3],
  ['Key (lower(nombre::text))=(x) already exists.', 1],
  ['Key (id_persona)=(4) already exists.', 1],
  ['Key (lower(btrim((email)::text)), "codigo")=(x, y) already exists.', 2],
])('un duplicado se explica con campos legibles: %s', (detail, cantidad) => {
  const error = toHttpDatabaseException({
    code: '23505',
    detail,
    constraint: 'ux_cualquiera',
    message: 'duplicate key value violates unique constraint',
  });
  const { message, error: detalle } = error?.getResponse() as Fila;
  expect(message).toMatch(/^Ya existe un registro con ese valor en /);
  expect(message).not.toMatch(TECNICO);
  expect(message).not.toMatch(/-1|coalesce|lower|el mismo/i);
  expect(detalle.fields).toHaveLength(cantidad);
});

it('un error técnico de la base no llega a la persona', () => {
  for (const message of ['clase_por_hora no existe (id_clase=4)', "valor '-1'::integer inválido"]) {
    const respuesta = toHttpDatabaseException({ code: 'P0001', message })?.getResponse() as Fila;
    expect(respuesta.message).toBe('La operación no está permitida.');
  }
});

describe('Respuestas reales', () => {
  let e: Entorno;
  beforeAll(async () => {
    e = await crearEntorno('mensajes');
  });
  afterAll(() => e?.cerrar());

  it('asignar dos veces la misma cuenta', async () => {
    const cuerpo = {
      entidad_tipo: 'ESTUDIANTE_CXC',
      id_persona_estudiante: await crearEstudiante(e),
      id_cuenta: await cuentaPorCodigo(e, '1.1.01.001'),
    };
    const insertar = () =>
      e.sql(
        `INSERT INTO contabilidad.cuenta_asignacion (entidad_tipo, id_persona_estudiante, id_cuenta) VALUES ($1, $2, $3)`,
        Object.values(cuerpo),
      );
    await insertar();
    const respuesta = toHttpDatabaseException(await insertar().catch((error) => error))?.getResponse() as Fila;
    expect(respuesta.message).toBe('Esa cuenta ya está asignada a esta persona para el mismo uso.');
  });

  it('editar un asiento, pedir una ruta o un recurso que no existe', async () => {
    const respuestas = [
      await e.llamar('put', 'contabilidad/transaccion/1', { glosa: 'x' }),
      await e.llamar('put', 'contabilidad/transaccion-venta/1', { observaciones: 'x' }),
      await e.llamar('post', 'contabilidad/transaccion', { glosa: 'x' }),
      await e.llamar('get', 'no-existe/nada'),
      await e.llamar('get', 'inventario/no-existe'),
      await e.llamar('get', 'servicios_educativos/clase-por-hora/999999'),
    ];
    expect(respuestas.map((r) => r.status)).toEqual([409, 409, 400, 404, 404, 404]);
    for (const { body } of respuestas) expect(body.message).not.toMatch(TECNICO);
  });

  it('guardar, listar y equivocarse en un asiento tampoco nombran tablas ni campos internos', async () => {
    const { id_edificio } = await crearEscuela(e);
    const espacio = { id_edificio, tipo: 'AULA', tipo_aula: 'TEORIA', nombre: 'Aula 2' };
    const respuestas = [
      await e.llamar('post', 'infraestructura/espacio', espacio),
      await e.llamar('get', 'servicios_educativos/clase-por-hora'),
      await e.llamar('get', 'contabilidad/reportes/libro-diario'),
      await e.llamar('post', 'contabilidad/transaccion/con-movimientos', {
        transaccion: { tipo_transaccion: 'AJUSTE', fecha_transaccion: '2026-07-10' },
        movimientos: [{ id_cuenta: 1, debe: -1 }, {}],
      }),
      await e.llamar('post', 'contabilidad/transaccion/con-movimientos', {
        transaccion: { tipo_transaccion: 'AJUSTE', fecha_transaccion: 'ayer' },
        movimientos: [],
      }),
    ];
    expect(respuestas.map((r) => r.status)).toEqual([201, 200, 400, 400, 400]);
    for (const { body } of respuestas) expect(body.message).not.toMatch(/\[|[a-z]_[a-z]|movimientos debe/);
  });

  it('las descripciones sembradas no nombran tablas', async () => {
    const filas = await e.sql(`SELECT descripcion FROM servicios_educativos.producto_educativo`);
    for (const { descripcion } of filas) expect(descripcion ?? '').not.toMatch(TECNICO);
  });

  it('un traspaso al mismo espacio responde 422; entre dos distintos se guarda', async () => {
    const { id_aula, id_edificio } = await crearEscuela(e);
    const [otro] = await e.sql(
      `INSERT INTO infraestructura.espacio (id_edificio, tipo, categoria_sala, nombre)
       VALUES ($1, 'SALA', 'TIENDA', 'Tienda') RETURNING id_espacio`,
      [id_edificio],
    );
    const id_bien = await crearProducto(e);
    const traspasar = (id_espacio_entrada: number) =>
      e.llamar('post', 'inventario/movimiento-detalle', {
        ...{ id_bien, cantidad: 1, tipo_movimiento: 'TRASPASO', id_espacio_salida: id_aula, id_espacio_entrada },
      });
    const igual = await traspasar(id_aula);
    expect([igual.status, igual.body.error.fields]).toEqual([422, ['id_espacio_entrada', 'id_espacio_salida']]);
    const distinto = await traspasar(Number(otro.id_espacio));
    expect(distinto.status).toBe(201);
    const editado = await e.llamar('patch', `inventario/movimiento-detalle/${distinto.body.data.id_movimiento}`, {
      id_espacio_entrada: id_aula,
    });
    expect(editado.status).toBe(422);
  });
});
