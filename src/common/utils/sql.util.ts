const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function quoteIdentifier(identifier: string): string {
  if (!IDENTIFIER_REGEX.test(identifier)) {
    throw new Error(`Identificador SQL inválido: ${identifier}`);
  }
  return `"${identifier}"`;
}

export function quoteTable(schema: string, table: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
}

const CON_TILDE = 'áéíóúàèìòùäëïöüâêîôûñ';
const SIN_TILDE = 'aeiouaeiouaeiouaeioun';

/** Texto sin tildes ni mayúsculas, para buscar «maria» y encontrar «MARÍA», sea cual sea el idioma de la base. */
export const sinTildes = (sql: string) =>
  `LOWER(translate(${sql}, '${CON_TILDE}${CON_TILDE.toUpperCase()}', '${SIN_TILDE}${SIN_TILDE}'))`;
