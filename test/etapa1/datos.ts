import { Entorno, Fila } from './entorno';

let secuencia = 0;
export const unico = (prefijo: string) => `${prefijo}-${process.pid}-${++secuencia}`;

async function insertar(entorno: Entorno, tabla: string, datos: Fila): Promise<Fila> {
  const campos = Object.keys(datos);
  const filas = await entorno.sql(
    `INSERT INTO ${tabla} (${campos.join(', ')}) VALUES (${campos.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    Object.values(datos),
  );
  return filas[0];
}

export async function crearPersona(entorno: Entorno, nombres = 'Alumno'): Promise<number> {
  return Number((await insertar(entorno, 'persona.persona', { nombres, apellidos: 'Prueba' })).id_persona);
}

export async function crearEstudiante(entorno: Entorno): Promise<number> {
  const id = await crearPersona(entorno);
  await insertar(entorno, 'persona.persona_estudiante', {
    id_persona: id,
    tipo: 'UNIVERSITARIO',
    carrera: 'Derecho',
    anio_ingreso: 2025,
  });
  return id;
}

/** Aula, tutor y materia para dictar clases. */
export async function crearEscuela(entorno: Entorno) {
  const sucursal = await insertar(entorno, 'infraestructura.sucursal', { codigo: unico('S'), nombre: 'Central' });
  const edificio = await insertar(entorno, 'infraestructura.edificio', {
    id_sucursal: sucursal.id_sucursal,
    codigo: unico('E'),
    nombre: 'Principal',
  });
  const aula = await insertar(entorno, 'infraestructura.espacio', {
    id_edificio: edificio.id_edificio,
    tipo: 'AULA',
    tipo_aula: 'TEORIA',
    nombre: 'Aula 1',
  });
  const tutor = await insertar(entorno, 'persona.persona_tutor', {
    id_persona: await crearPersona(entorno, 'Tutor'),
    pago_por_hora: 45,
    nivel_experiencia: 'SENIOR',
    tipo_estudiante_especialidad: 'UNIVERSITARIO',
  });
  const [materia] = await entorno.sql(`SELECT id_tree FROM servicios_educativos.materia_tree ORDER BY 1 LIMIT 1`);
  return {
    id_edificio: Number(edificio.id_edificio),
    id_aula: Number(aula.id_espacio),
    id_tutor: Number(tutor.id_tutor),
    id_materia_tree: Number(materia.id_tree),
  };
}

export async function crearProducto(entorno: Entorno, datos: Fila = {}): Promise<number> {
  const bien = await insertar(entorno, 'inventario.bien', {
    sku: unico('SKU'),
    nombre: 'Cuaderno',
    tipo: 'MERCADERIA',
    controla_inventario_loteable: true,
    es_producto_tienda: true,
    metodo_valuacion: 'PROM',
    costo_referencia: 5,
    precio_referencia: 12,
    ...datos,
  });
  return Number(bien.id_bien);
}

export async function crearLote(
  entorno: Entorno,
  idBien: number,
  cantidad: number,
  costo: number,
  fecha = '2026-05-02',
) {
  const lote = await insertar(entorno, 'inventario.bien_lote', {
    id_bien: idBien,
    lote_codigo: unico('L'),
    fecha_compra: fecha,
    cantidad_compra: cantidad,
    costo_compra_unitario: costo,
  });
  return Number(lote.id_lote);
}

export async function stockDe(entorno: Entorno, idBien: number): Promise<number> {
  const [fila] = await entorno.sql(`SELECT cantidad_disponible FROM inventario.v_stock_bien WHERE id_bien = $1`, [
    idBien,
  ]);
  return Number(fila.cantidad_disponible);
}

export async function cuentaPorCodigo(entorno: Entorno, codigo: string): Promise<number> {
  const [cuenta] = await entorno.sql(`SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = $1`, [codigo]);
  if (!cuenta) throw new Error(`No existe la cuenta ${codigo} en la base de prueba.`);
  return Number(cuenta.id_cuenta);
}

/** `{ codigo: neto }` (debe menos haber) de un asiento. */
export async function netosPorCuenta(entorno: Entorno, idTransaccion: number): Promise<Record<string, number>> {
  const filas = await entorno.sql(
    `SELECT c.codigo, SUM(m.debe - m.haber) AS neto
       FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.cuenta c USING (id_cuenta)
      WHERE m.id_transaccion = $1 GROUP BY 1`,
    [idTransaccion],
  );
  return Object.fromEntries(filas.map((fila) => [fila.codigo, Number(fila.neto)]));
}
