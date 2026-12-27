/**
 * Campos que nunca salen ni entran por la API, sea cual sea el recurso.
 *
 * Es la única lista: la usan los metadatos del CRUD (para que no existan como columna
 * filtrable, ordenable ni escribible) y el interceptor de respuesta (para que ningún
 * endpoint nuevo los devuelva por descuido con un `RETURNING *`).
 */
export const SENSITIVE_FIELDS: ReadonlySet<string> = new Set([
  'contrasena_hash',
  'token_hash',
  'sessionTokenHash',
  'deviceTokenHash',
  'selector_hash',
  'actual_hash',
  'anterior_hash',
  'equipo_hash',
]);

/** Quita los campos sensibles en el propio objeto, a cualquier profundidad, y lo devuelve. */
export function stripSensitiveFields<T>(value: T): T {
  // Los listados repiten el mismo arreglo en `data`, `rows`, `items` y `records`:
  // recordar lo ya visitado evita recorrerlo cuatro veces y corta posibles ciclos.
  visit(value, new Set<object>());
  return value;
}

function visit(value: unknown, seen: Set<object>): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) visit(item, seen);
    return;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;

  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (SENSITIVE_FIELDS.has(key)) delete record[key];
    else visit(record[key], seen);
  }
}
