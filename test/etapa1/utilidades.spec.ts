import { HttpException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { conIndice, detalleDeError } from '../../src/common/errors/error-negocio';
import { leerClaveIdempotencia } from '../../src/common/idempotencia/idempotencia.decorator';
import { huellaDe } from '../../src/common/idempotencia/idempotencia.service';
import { redondear, toMoneyNumber } from '../../src/common/utils/accounting.util';
import { toHttpDatabaseException } from '../../src/common/utils/database-error.util';
import { aHoraDeNegocio, exigirFecha, horaLaPaz, hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { normalizarMotivoClase } from '../../src/common/utils/motivo-clase.util';
import { etiquetaOpcion } from '../../src/modules/catalogos/opciones-etiquetas';
import { valoresDelCheck } from '../../src/modules/catalogos/opciones.service';

describe('Fechas de negocio en La Paz', () => {
  it('a las 19:59 y a las 20:01 sigue siendo el mismo día', () => {
    // La Paz es UTC-4: a las 20:00 ya es el día siguiente en UTC.
    expect(hoyLaPaz(new Date('2026-07-10T23:59:00Z'))).toBe('2026-07-10');
    expect(hoyLaPaz(new Date('2026-07-11T00:01:00Z'))).toBe('2026-07-10');
    expect(hoyLaPaz(new Date('2026-07-11T04:00:00Z'))).toBe('2026-07-11');
    expect(horaLaPaz(new Date('2026-07-11T00:01:00Z'))).toContain('20:01');
  });

  it('una hora sin zona es la de La Paz; con zona se convierte', () => {
    expect(aHoraDeNegocio('2026-07-10T20:01', 'h')).toMatch(/^2026-07-10[T ]20:01/);
    expect(aHoraDeNegocio('2026-07-11T00:01:00Z', 'h')).toMatch(/^2026-07-10[T ]20:01/);
    expect(aHoraDeNegocio('2026-07-10T20:01:00-04:00', 'h')).toMatch(/^2026-07-10[T ]20:01/);
  });

  it.each(['2026-02-30', '10/07/2026', '2026-13-01', 'ayer'])('rechaza la fecha %s', (fecha) => {
    expect(() => exigirFecha(fecha, 'fecha')).toThrow(HttpException);
  });
});

describe('Dinero', () => {
  it('redondea medios centavos hacia arriba aunque el binario no los represente', () => {
    expect([1.005, 2.675, 1.115, 0.285].map((v) => redondear(v))).toEqual([1.01, 2.68, 1.12, 0.29]);
    expect(redondear(-1.005)).toBe(-1.01);
    expect(toMoneyNumber('10.10')).toBe(10.1);
  });
});

describe('Errores de la base', () => {
  const fallo = (datos: Record<string, unknown>) => {
    const original = Object.assign(new Error('detalle interno'), datos);
    return toHttpDatabaseException(new QueryFailedError('INSERT …', [], original)) as HttpException;
  };

  it.each([
    [{ code: '23505', constraint: 'x_unq', detail: 'Key (sku)=(A) already exists.' }, 409, 'sku'],
    [{ code: '23502', column: 'nombre' }, 400, 'nombre'],
    [{ code: '55000', message: 'El periodo 2026-07 está CERRADO.' }, 409, null],
    [{ code: '22P02', message: 'invalid input syntax for type bigint: "abc"' }, 400, null],
    [{ code: '22003', message: 'out of range' }, 400, null],
  ])('%j se responde como %i', (datos, estado, campo) => {
    const error = fallo(datos);
    expect(error.getStatus()).toBe(estado);
    expect(detalleDeError(error, estado).field).toBe(campo);
    expect(error.message).not.toMatch(/invalid input|duplicate key|INSERT/);
  });

  it('un error inesperado no se disfraza de error del usuario', () => {
    expect(fallo({ code: '42P01', message: 'relation does not exist' })).toBeNull();
  });

  it('en un lote indica la fila', () => {
    const error = conIndice(fallo({ code: '23502', column: 'nombre' }), 2) as HttpException;
    expect(detalleDeError(error, 400)).toMatchObject({ index: 2, field: 'nombre' });
    expect(error.message).toMatch(/^Fila 3:/);
  });
});

describe('Idempotencia', () => {
  it('la huella no depende del orden de las claves, sí del contenido y la operación', () => {
    const huella = huellaDe('venta', { a: 1, b: [{ c: 2, d: 3 }] });
    expect(huellaDe('venta', { b: [{ d: 3, c: 2 }], a: 1 })).toBe(huella);
    expect(huellaDe('venta', { a: 1, b: [{ c: 2, d: 4 }] })).not.toBe(huella);
    expect(huellaDe('asiento', { a: 1, b: [{ c: 2, d: 3 }] })).not.toBe(huella);
  });

  it('valida la cabecera', () => {
    expect(leerClaveIdempotencia(undefined)).toBeUndefined();
    expect(leerClaveIdempotencia('3f0c6a52-aaaa-bbbb')).toBe('3f0c6a52-aaaa-bbbb');
    expect(() => leerClaveIdempotencia('corta')).toThrow(HttpException);
    expect(() => leerClaveIdempotencia('con espacios dentro')).toThrow(HttpException);
  });
});

describe('Catálogos', () => {
  it('reconoce los motivos con y sin acento', () => {
    expect(['Práctico', 'PRACTICO', ' recuperación '].map((motivo) => normalizarMotivoClase(motivo))).toEqual([
      'PRÁCTICO',
      'PRÁCTICO',
      'RECUPERACIÓN',
    ]);
    expect(normalizarMotivoClase('')).toBeUndefined();
    expect(() => normalizarMotivoClase('PASEO')).toThrow(HttpException);
  });

  it('lee valores de un CHECK y los presenta en español', () => {
    expect(
      valoresDelCheck(`CHECK (((x)::text = ANY ((ARRAY['A'::character varying, 'D''E'::text])::text[])))`),
    ).toEqual(['A', "D'E"]);
    expect(valoresDelCheck('CHECK ((monto > (0)::numeric))')).toBeNull();
    expect(['PLAZO_FIJO', 'FRANCES', 'Activo'].map(etiquetaOpcion)).toEqual([
      'Plazo fijo',
      'Francés (cuota fija)',
      'Activo',
    ]);
  });
});
