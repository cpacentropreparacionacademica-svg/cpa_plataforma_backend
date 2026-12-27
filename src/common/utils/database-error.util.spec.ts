import { toHttpDatabaseException } from './database-error.util';

describe('Sin conexiones libres', () => {
  it.each([
    ['PostgreSQL no admite más', { code: '53300', message: 'sorry, too many clients already' }],
    ['está arrancando', { code: '57P03', message: 'the database system is starting up' }],
    ['no hubo turno a tiempo', new Error('timeout exceeded when trying to connect')],
    ['TypeORM lo envuelve', { message: 'x', driverError: { code: '53300', message: 'too many connections for role' } }],
  ])('%s: 503 y que intente de nuevo', (_caso, error) => {
    const conocido = toHttpDatabaseException(error);
    expect(conocido?.getStatus()).toBe(503);
    expect(conocido?.getResponse()).toMatchObject({
      message: 'Hay mucha gente a la vez, intenta de nuevo.',
      error: { code: 'REINTENTAR' },
    });
  });

  it('si ya se había enviado, pide revisar antes de repetir', () => {
    const conocido = toHttpDatabaseException(new Error('Query read timeout'));
    expect(conocido?.getStatus()).toBe(503);
    expect(conocido?.message).toMatch(/revisa si ya quedó registrado/);
  });
});
