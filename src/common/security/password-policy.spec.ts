import { assertPasswordPolicy, generateTemporaryPassword } from './password-policy';

describe('Política de claves', () => {
  it('acepta una frase larga', () =>
    expect(() => assertPasswordPolicy('caballo grapa correcto', 'ana.perez')).not.toThrow());

  it.each([
    ['corta', 'abc123'],
    ['larguísima', 'aB3$x'.repeat(30)],
    ['repetitiva', 'abababababababab'],
    ['con el usuario', 'mi-ANA.PEREZ-2026'],
  ])('rechaza una clave %s', (_case, password) => expect(() => assertPasswordPolicy(password, 'ana.perez')).toThrow());

  it('genera claves temporales distintas que cumplen la política', () => {
    const generated = Array.from({ length: 50 }, generateTemporaryPassword);
    expect(new Set(generated).size).toBe(50);
    for (const password of generated) expect(() => assertPasswordPolicy(password)).not.toThrow();
  });
});
