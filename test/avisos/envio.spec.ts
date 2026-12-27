import { createDecipheriv, createHmac, createPublicKey, generateKeyPairSync, verify } from 'crypto';
import { clavesValidas, endpointConocido } from '../../src/modules/avisos/envio/destinos';
import { llavesIos, llavesWeb } from '../../src/modules/avisos/envio/llaves';
import { cifrar, firmar, Mensaje, paraIphone, paraNavegador } from '../../src/modules/avisos/envio/mensajes';
import { enlaceDe, PorAvisar, redactar } from '../../src/modules/avisos/textos';
import { navegador, variablesDePrueba } from './equipos';

const mensaje: Mensaje = {
  ...{ id: '7', tipo: 'CLASE_PRONTO', titulo: 'Clase a las 15:00', texto: 'Matemática en Aula 2.' },
  ...{ enlace: '/calendario?cita=9', vigencia: 900 },
};
const leerDe = (variables: Record<string, string>) => (nombre: string) => variables[nombre] ?? '';
const partes = (token: string) =>
  token
    .split('.')
    .slice(0, 2)
    .map((parte) => JSON.parse(Buffer.from(parte, 'base64url').toString()));

/** Lo que hace el navegador al recibir: descifra con sus propias claves, sin usar el código de la API. */
function abrir(cuerpo: Buffer, equipo: ReturnType<typeof navegador>): Buffer {
  const hmac = (llave: Buffer, dato: Buffer) => createHmac('sha256', llave).update(dato).digest();
  const [sal, suya, cifrado] = [cuerpo.subarray(0, 16), cuerpo.subarray(21, 86), cuerpo.subarray(86)];
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), equipo.curva.getPublicKey(), suya, Buffer.from([1])]);
  const base = hmac(sal, hmac(hmac(Buffer.from(equipo.auth, 'base64url'), equipo.curva.computeSecret(suya)), info));
  const derivar = (que: string, largo: number) => hmac(base, Buffer.from(`${que}\0\x01`)).subarray(0, largo);
  const abridor = createDecipheriv(
    'aes-128-gcm',
    derivar('Content-Encoding: aes128gcm', 16),
    derivar('Content-Encoding: nonce', 12),
  );
  abridor.setAuthTag(cifrado.subarray(-16));
  const claro = Buffer.concat([abridor.update(cifrado.subarray(0, -16)), abridor.final()]);
  expect(claro[claro.length - 1]).toBe(2);
  return claro.subarray(0, -1);
}

describe('Web Push', () => {
  it('cifra igual que el ejemplo de la norma (RFC 8291, sección 5)', () => {
    const b = (texto: string) => Buffer.from(texto, 'base64url');
    const cifrado = cifrar(
      Buffer.from('When I grow up, I want to be a watermelon'),
      {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      { privada: b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), sal: b('DGv6ra1nlYgDCS1FRnbzlw') },
    );
    expect(cifrado.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('el navegador lo abre con sus claves y la firma es de CPA para ese servicio', () => {
    const equipo = navegador();
    const variables = variablesDePrueba();
    const llaves = llavesWeb(leerDe(variables));
    if (!llaves) throw new Error('faltan llaves');
    const { url, cabeceras, cuerpo } = paraNavegador(
      mensaje,
      { direccion: equipo.endpoint, p256dh: equipo.p256dh, auth: equipo.auth },
      llaves,
    );
    const { vigencia, ...recibido } = mensaje;
    expect(JSON.parse(abrir(cuerpo, equipo).toString())).toEqual(recibido);
    expect([url, cabeceras.TTL]).toEqual([equipo.endpoint, String(vigencia)]);

    const [, token, publica] = /^vapid t=([^,]+), k=(.+)$/.exec(cabeceras.Authorization) as RegExpExecArray;
    expect(publica).toBe(variables.AVISOS_WEB_PUBLICA);
    expect(partes(token)[1]).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'https://cpa.example' });
    const [cabecera, datos, firma] = token.split('.');
    expect(
      verify(
        'sha256',
        Buffer.from(`${cabecera}.${datos}`),
        { key: createPublicKey(llaves.privada), dsaEncoding: 'ieee-p1363' },
        Buffer.from(firma, 'base64url'),
      ),
    ).toBe(true);
  });

  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://wns2-by3p.notify.windows.com/w/?token=abc',
  ])('admite %s', (endpoint) => expect(endpointConocido(endpoint)).toBe(endpoint));

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/abc',
    'https://fcm.googleapis.com.example.com/abc',
    'https://otro-fcm.googleapis.com/abc',
    'https://notify.windows.com.example/abc',
    'https://usuario:clave@fcm.googleapis.com/abc',
    'https://fcm.googleapis.com@127.0.0.1/abc',
    'https://127.0.0.1/abc',
    'https://[::1]/abc',
    'https://localhost/abc',
    'file:///etc/hosts',
    'no es una dirección',
    `https://fcm.googleapis.com/${'a'.repeat(1000)}`,
  ])('rechaza %s', (endpoint) => expect(endpointConocido(endpoint)).toBeNull());

  it('rechaza claves que no son de una suscripción', () => {
    const { p256dh, auth } = navegador();
    expect(clavesValidas(p256dh, auth)).toBe(true);
    expect(clavesValidas(p256dh, 'corta')).toBe(false);
    expect(clavesValidas(Buffer.alloc(65, 4).toString('base64url'), auth)).toBe(false);
    expect(clavesValidas('', '')).toBe(false);
  });
});

describe('Llaves', () => {
  const todas = variablesDePrueba();
  const sin = (nombre: string) => leerDe({ ...todas, [nombre]: '' });

  it.each(['AVISOS_WEB_PUBLICA', 'AVISOS_WEB_PRIVADA', 'AVISOS_WEB_CONTACTO'])('sin %s no hay web', (nombre) =>
    expect(llavesWeb(sin(nombre))).toBeNull(),
  );
  it.each(['APNS_LLAVE', 'APNS_ID_LLAVE', 'APNS_ID_EQUIPO', 'APNS_APP'])('sin %s no hay iPhone', (nombre) =>
    expect(llavesIos(sin(nombre))).toBeNull(),
  );

  it('una pareja equivocada, un correo de contacto o un entorno desconocido no valen', () => {
    const otra = variablesDePrueba().AVISOS_WEB_PUBLICA;
    expect(() => llavesWeb(leerDe({ ...todas, AVISOS_WEB_PUBLICA: otra }))).toThrow();
    expect(() => llavesWeb(leerDe({ ...todas, AVISOS_WEB_CONTACTO: 'mailto:alguien@example.invalid' }))).toThrow();
    expect(() => llavesIos(leerDe({ ...todas, APNS_ENTORNO: 'otro' }))).toThrow();
    expect(() => llavesIos(leerDe({ ...todas, APNS_LLAVE: 'no es una llave' }))).toThrow();
  });

  it('la llave .p8 llega con saltos de verdad o escritos como \\n', () => {
    expect(todas.APNS_LLAVE).toContain('\\n');
    const seguida = llavesIos(leerDe(todas));
    const conSaltos = llavesIos(leerDe({ ...todas, APNS_LLAVE: todas.APNS_LLAVE.replace(/\\n/g, '\n') }));
    expect(seguida?.privada.equals(conSaltos?.privada as never)).toBe(true);
  });

  it('el entorno de APNs es producción si no se dice', () => {
    expect(llavesIos(leerDe(todas))?.servidor).toBe('https://api.push.apple.com');
    expect(llavesIos(leerDe({ ...todas, APNS_ENTORNO: 'pruebas' }))?.servidor).toBe(
      'https://api.sandbox.push.apple.com',
    );
  });
});

it('iPhone: el enlace va fuera de `aps` y es una ruta', () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const llaves = {
    ...{ privada: privateKey, idLlave: 'LLAVE', idEquipo: 'EQUIPO', app: 'app.de.prueba' },
    servidor: 'https://api.push.apple.com',
  };
  const firma = firmar({ kid: 'LLAVE' }, { iss: 'EQUIPO', iat: 1 }, privateKey);
  expect(partes(firma)).toEqual([
    { alg: 'ES256', kid: 'LLAVE' },
    { iss: 'EQUIPO', iat: 1 },
  ]);
  const { url, cabeceras, cuerpo } = paraIphone(mensaje, 'ab'.repeat(32), llaves, firma);
  expect(url).toBe(`https://api.push.apple.com/3/device/${'ab'.repeat(32)}`);
  expect(cabeceras).toMatchObject({ 'apns-topic': 'app.de.prueba', 'apns-push-type': 'alert' });
  expect(JSON.parse(cuerpo.toString())).toEqual({
    aps: { alert: { title: mensaje.titulo, body: mensaje.texto }, sound: 'default' },
    ...{ id: '7', tipo: 'CLASE_PRONTO', enlace: '/calendario?cita=9' },
  });
});

describe('Textos', () => {
  const clase = (nombre: string, datos = {}) => ({
    ...{
      origen: 'CITA' as const,
      id: '1',
      id_enlace: '1',
      nombre,
      aula: 'Aula 2',
      detalle: null,
      propia: false,
      como_tutor: false,
    },
    ...datos,
  });
  const aviso = (tipo: PorAvisar['tipo'], clases: PorAvisar['clases'], hora = '2027-03-01T15:00:00'): PorAvisar => ({
    ...{ id_persona: '1', tipo, hora, hoy: '2027-03-01', vence: hora, clases },
  });

  it('una clase, varias y la de otro día', () => {
    expect(redactar(aviso('CLASE_PRONTO', [clase('Física', { propia: true })]))).toEqual({
      titulo: 'Clase a las 15:00',
      texto: 'Tu clase: Física en Aula 2.',
    });
    const cinco = ['A', 'B', 'C', 'D', 'E'].map((nombre) => clase(nombre));
    expect(redactar(aviso('CLASE_PRONTO', cinco))).toEqual({
      titulo: '5 clases a las 15:00',
      texto: 'A, B, C y 2 más.',
    });
    expect(redactar(aviso('CLASE_NO_INICIO', cinco.slice(0, 2), '2027-02-28T15:00:00')).texto).toBe(
      'A (no se pudo iniciar) y B (no se pudo iniciar), de las 15:00 del 28/02. Revísalas en el calendario.',
    );
  });

  it('nombres larguísimos caben en la base', () => {
    const largas = Array.from({ length: 9 }, () => clase('x'.repeat(300), { aula: 'y'.repeat(300) }));
    const tipos = [
      'CLASE_PRONTO',
      'CLASE_EMPIEZA',
      'CLASE_NO_INICIO',
      'FALTA_ASISTENCIA',
      'FALTA_CERRAR',
      'CURSO_TERMINA',
    ];
    for (const tipo of tipos as Array<PorAvisar['tipo']>) {
      for (const clases of [largas, largas.slice(0, 1)]) {
        const { titulo, texto } = redactar(aviso(tipo, clases, '2027-02-27T15:00:00'));
        expect(titulo.length).toBeLessThanOrEqual(120);
        expect(texto.length).toBeLessThanOrEqual(400);
      }
    }
  });

  it('lleva a cada quien a su pantalla', () => {
    const sesion = clase('Curso', { origen: 'SESION', id_enlace: '8' });
    expect(enlaceDe(aviso('CLASE_PRONTO', [clase('Física')]))).toBe('/calendario?cita=1');
    expect(enlaceDe(aviso('CLASE_PRONTO', [sesion]))).toBe('/calendario?curso=8');
    expect(enlaceDe(aviso('CLASE_PRONTO', [{ ...sesion, como_tutor: true }]))).toBe('/tutor/cursos/8');
    expect(enlaceDe(aviso('CLASE_PRONTO', [sesion, sesion]))).toBe('/calendario?fecha=2027-03-01');
  });
});
