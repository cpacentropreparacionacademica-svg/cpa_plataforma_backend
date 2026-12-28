import { parseCorsOrigins, validateEnvironment } from './environment.schema';

describe('environment configuration', () => {
  it('rejects wildcard origins', () => {
    expect(() => parseCorsOrigins('https://*.example.com')).toThrow('does not accept wildcards');
  });

  /**
   * Estos tres son los errores de configuración que más veces dejan el contenedor
   * en bucle de reinicios. El mensaje debe nombrar el valor ofensor: un «Invalid URL»
   * a secas no dice ni qué variable revisar.
   */
  it('rejects an origin without a scheme naming the offending value', () => {
    expect(() => parseCorsOrigins('app.example.com')).toThrow(
      'CORS origin must be an exact HTTP(S) origin: app.example.com',
    );
  });

  it('rejects an origin with a trailing slash', () => {
    expect(() => parseCorsOrigins('https://app.example.com/')).toThrow('must be an exact HTTP(S) origin');
  });

  it('rejects an origin that carries a path', () => {
    expect(() => parseCorsOrigins('https://app.example.com/app')).toThrow('must be an exact HTTP(S) origin');
  });

  it('accepts several origins separated by commas, trimming spaces', () => {
    expect(parseCorsOrigins('https://a.example.com, https://b.example.com')).toEqual([
      'https://a.example.com',
      'https://b.example.com',
    ]);
  });

  it('accepts the iPhone app origin only when it is listed and exact', () => {
    expect(parseCorsOrigins('https://a.example.com,capacitor://localhost')).toEqual([
      'https://a.example.com',
      'capacitor://localhost',
    ]);
    expect(parseCorsOrigins('https://a.example.com')).not.toContain('capacitor://localhost');
    for (const otro of ['capacitor://localhost/', 'capacitor://otro', 'ionic://localhost']) {
      expect(() => parseCorsOrigins(otro)).toThrow('must be an exact HTTP(S) origin');
    }
  });

  it('fails closed when production authentication or secure cookies are disabled', () => {
    expect(() => validateEnvironment({
      NODE_ENV: 'production',
      PGPASSWORD: 'test-only',
      CORS_ORIGINS: 'https://app.example.com',
      AUTH_REQUIRED: 'false',
      SESSION_COOKIE_SECURE: 'false',
    })).toThrow();
  });

  it('normalises an exact production configuration', () => {
    const environment = validateEnvironment({
      NODE_ENV: 'production',
      PGPASSWORD: 'test-only',
      CORS_ORIGINS: 'https://app.example.com',
      AUTH_REQUIRED: 'true',
      SESSION_COOKIE_SECURE: 'true',
    });

    expect(environment.PGPORT).toBe('5432');
    expect(environment.CORS_ORIGINS).toBe('https://app.example.com');
  });

  it('la dirección de las llaves del navegador es exacta, por HTTPS y de su propio dominio', () => {
    const con = (WEBAUTHN_ORIGEN: string, WEBAUTHN_RP_ID: string) => () =>
      validateEnvironment({ PGPASSWORD: 'test-only', WEBAUTHN_ORIGEN, WEBAUTHN_RP_ID });
    expect(con('', '')).not.toThrow();
    expect(con('https://cpa.example.com', 'cpa.example.com')).not.toThrow();
    expect(con('https://cpa.example.com', 'example.com')).not.toThrow();
    expect(con('http://localhost:5173', 'localhost')).not.toThrow();
    for (const [origen, rpId] of [
      ['https://cpa.example.com', ''],
      ['', 'cpa.example.com'],
      ['https://cpa.example.com/', 'cpa.example.com'],
      ['http://cpa.example.com', 'cpa.example.com'],
      ['https://cpa.example.com', 'otro.example.com'],
      ['https://malcpa.example.com', 'cpa.example.com'],
      ['https://a.example.com,https://b.example.com', 'example.com'],
      ['capacitor://localhost', 'localhost'],
    ]) expect(con(origen, rpId)).toThrow(/WEBAUTHN|CORS origin/);
  });
});
