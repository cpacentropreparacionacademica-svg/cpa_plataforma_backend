import { randomBytes } from 'crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type AuthenticationResponseJSON, generateAuthenticationOptions, generateRegistrationOptions, type RegistrationResponseJSON,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { decodeClientDataJSON } from '@simplewebauthn/server/helpers';
import { Response } from 'express';
import { EntityManager, QueryFailedError } from 'typeorm';
import { RegistroAuditoriaService } from '../../../common/auditoria/registro-auditoria.service';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { OpaqueSessionService } from '../../../common/services/opaque-session.service';
import type { AuthUser } from '../../../common/types/auth-user.type';
import { generateOpaqueToken, sha256 } from '../../../common/utils/crypto.util';
import { AuthRepository } from '../auth.repository';
import { LoginThrottleService } from '../login-throttle.service';
import { SesionAbiertaService } from '../sesion-abierta.service';
import { EquiposRepository } from './equipos.repository';
import { EquiposService, Origen } from './equipos.service';
import { LlavesRepository, PropositoReto } from './llaves.repository';

/** Lo que el celular espera a la persona, y lo que vale el reto: algo más, por si la red es lenta. */
const ESPERA_MS = 120_000;
const MINUTOS_RETO = 5;
/** ES256 y RS256: los dan los iPhone, los Android y los Windows. Los mismos al pedir y al comprobar. */
const ALGORITMOS = [-7, -257];
const LARGO_MAXIMO_ID = 1400;

/** Con prefijo: nunca coincide con el selector de una credencial de la app. */
const selectorDe = (idCredencial: string): string => sha256(`llave:${idCredencial}`);

/**
 * La llave la guarda el celular tras la huella o el rostro, y firma un reto que se le da en el momento. Es un equipo
 * de confianza más: mismo plazo, mismo máximo y mismos motivos para dejar de valer.
 */
@Injectable()
export class LlavesService {
  constructor(
    private readonly llaves: LlavesRepository,
    private readonly equipos: EquiposRepository,
    private readonly confianza: EquiposService,
    private readonly usuarios: AuthRepository,
    private readonly sesiones: OpaqueSessionService,
    private readonly throttle: LoginThrottleService,
    private readonly auditoria: RegistroAuditoriaService,
    private readonly sesion: SesionAbiertaService,
    private readonly config: ConfigService,
  ) {}

  async opcionesParaActivar(actor: AuthUser) {
    const { rpID } = this.sitio();
    // Antes de pedir la huella: sin la clave recién escrita no serviría de nada ponerla.
    await this.equipos.transaccion((db) => this.confianza.exigirClaveReciente(db, actor));
    const nombre = String(actor.nombre_usuario);
    return generateRegistrationOptions({
      rpName: 'CPA',
      rpID,
      userName: nombre,
      userDisplayName: nombre,
      challenge: await this.nuevoReto({ para: 'ACTIVAR', idSesion: String(actor.id_sesion) }),
      timeout: ESPERA_MS,
      attestationType: 'none',
      supportedAlgorithmIDs: ALGORITMOS,
      // Solo el propio celular. Sin «residente» también sirve en los Android antiguos y en los que no tienen cuenta.
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
    });
  }

  async activar(actor: AuthUser, nombre: string, respuesta: Record<string, unknown>) {
    const { rpID, origen } = this.sitio();
    const reto = await this.gastarReto(respuesta, { para: 'ACTIVAR', idSesion: String(actor.id_sesion) });
    const { registrationInfo } = await verifyRegistrationResponse({
      response: respuesta as unknown as RegistrationResponseJSON,
      expectedChallenge: reto,
      expectedOrigin: origen,
      expectedRPID: rpID,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITMOS,
    }).catch(() => ({ registrationInfo: undefined }));
    if (!registrationInfo || registrationInfo.credential.id.length > LARGO_MAXIMO_ID) {
      throw llaveNoValida();
    }
    const { credential, credentialDeviceType } = registrationInfo;
    return this.equipos.transaccion(async (db) => {
      // El secreto no se le da a nadie: por el ingreso de la app esta fila no abre nada.
      const { id, vence } = await this.confianza.alta(db, actor, nombre, {
        selectorHash: selectorDe(credential.id),
        hash: sha256(generateOpaqueToken()),
      });
      await this.llaves.crear(
        db,
        id,
        { id_credencial: credential.id, clave_publica: Buffer.from(credential.publicKey), contador: credential.counter },
        credentialDeviceType === 'multiDevice',
      );
      return { credencial: credential.id, vence };
    }).catch((error: unknown) => {
      // Una llave ya registrada, de quien sea: ningún celular en regla la repite, y no se dice de más.
      throw esRepetida(error) ? llaveNoValida() : error;
    });
  }

  /** Quien vuelve a escribir su clave en el mismo navegador sigue con su llave: el plazo empieza de nuevo. */
  async renovar(actor: AuthUser, idCredencial: string) {
    this.sitio();
    return this.equipos.transaccion(async (db) => {
      const { vence, huella } = await this.confianza.exigirClaveReciente(db, actor);
      const equipo = await this.equipos.bloquearEquipo(db, selectorDe(idCredencial));
      if (!equipo || equipo.id_persona !== actor.idPersona || equipo.revocado || equipo.huella !== huella) {
        throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'Ese equipo ya no está en la lista.', { code: 'NO_ENCONTRADO' });
      }
      await this.equipos.hacerLugar(db, actor.idPersona, huella, equipo.id);
      await this.llaves.renovar(db, equipo.id, vence);
      return { vence };
    });
  }

  /** Lo mismo para cualquiera: no pregunta quién es ni lo da a entender. El navegador ya sabe cuál es su llave. */
  async opcionesParaEntrar() {
    const { rpID } = this.sitio();
    return generateAuthenticationOptions({
      rpID,
      challenge: await this.nuevoReto({ para: 'ENTRAR' }),
      timeout: ESPERA_MS,
      userVerification: 'required',
    });
  }

  async ingresar(respuesta: Record<string, unknown>, origen: Origen, response: Response) {
    this.sitio();
    const id = typeof respuesta.id === 'string' && respuesta.id.length <= LARGO_MAXIMO_ID ? respuesta.id : '';
    const idPersona = id ? await this.equipos.personaDe(selectorDe(id)) : null;
    // El mismo cupo que la credencial de la app: quien conoce una llave registrada no gasta el de la conexión.
    const intento = await this.throttle.reserveLogin({
      ip: origen.ip,
      identifier: `equipo:${idPersona ?? (id || 'sin-forma')}`,
      knownDeviceToken: idPersona ? id : undefined,
    });
    const reto = await this.gastarReto(respuesta, { para: 'ENTRAR' });
    const abierta = idPersona
      ? await this.equipos.transaccion((db) => this.usar(db, idPersona, respuesta as unknown as AuthenticationResponseJSON, reto, origen))
      : null;
    const usuario = abierta && idPersona ? await this.usuarios.getUserByIdPersona(idPersona) : null;
    if (!abierta || !usuario) {
      await this.auditoria.evento('INGRESO_FALLIDO', 'persona.persona_usuario', idPersona);
      throw new ErrorNegocio(HttpStatus.UNAUTHORIZED, 'Entra con tu clave en este equipo.', { code: 'EQUIPO_NO_VALIDO' });
    }
    await this.throttle.loginSucceeded(intento);
    this.sesion.ponerCookie(response, abierta.token);
    return { success: true, message: 'Login exitoso.', data: await this.sesion.datos(usuario, abierta.session, abierta.token) };
  }

  private async usar(db: EntityManager, idPersona: string, respuesta: AuthenticationResponseJSON, reto: string, origen: Origen) {
    const claveHash = await this.equipos.bloquearCuenta(db, idPersona);
    const equipo = await this.equipos.bloquearEquipo(db, selectorDe(respuesta.id));
    const llave = equipo && (await this.llaves.deEquipo(db, equipo.id));
    if (!claveHash || !equipo?.vigente || !llave) return null;

    const sitio = this.sitio();
    // Un contador que no avanza también lo rechaza la librería.
    const comprobada = await verifyAuthenticationResponse({
      response: respuesta,
      expectedChallenge: reto,
      expectedOrigin: sitio.origen,
      expectedRPID: sitio.rpID,
      requireUserVerification: true,
      credential: { id: llave.id_credencial, publicKey: new Uint8Array(llave.clave_publica), counter: llave.contador },
    }).catch(() => null);
    if (!comprobada?.verified) return null;

    await this.llaves.anotarUso(db, equipo.id, comprobada.authenticationInfo.newCounter);
    return this.sesiones.createSession(
      { idPersona, verifiedPasswordHash: claveHash, huellaEquipo: equipo.huella, tipo: 'EQUIPO', ...origen },
      db,
    );
  }

  /** Los valores exactos del entorno, nunca los de la petición. Sin ellos, la función no existe en este servidor. */
  private sitio(): { rpID: string; origen: string } {
    const rpID = this.config.get<string>('WEBAUTHN_RP_ID', '');
    const origen = this.config.get<string>('WEBAUTHN_ORIGEN', '');
    if (rpID && origen) return { rpID, origen };
    throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'Entrar con la huella todavía no está disponible en el navegador.', {
      code: 'LLAVES_APAGADAS',
    });
  }

  private async nuevoReto(proposito: PropositoReto): Promise<Uint8Array<ArrayBuffer>> {
    const reto = randomBytes(32);
    await this.llaves.guardarReto(sha256(reto.toString('base64url')), proposito, MINUTOS_RETO);
    return new Uint8Array(reto);
  }

  /** Se mira antes que la llave y contesta igual para cualquiera: el aviso no dice nada de ninguna cuenta. */
  private async gastarReto(respuesta: Record<string, unknown>, proposito: PropositoReto): Promise<string> {
    const reto = retoFirmado(respuesta);
    if (reto && (await this.llaves.gastarReto(sha256(reto), proposito))) return reto;
    throw new ErrorNegocio(HttpStatus.BAD_REQUEST, 'Pasó mucho tiempo. Intenta de nuevo.', { code: 'RETO_NO_VALIDO' });
  }
}

function llaveNoValida(): ErrorNegocio {
  return new ErrorNegocio(HttpStatus.BAD_REQUEST, 'El celular no confirmó tu huella o tu rostro. Intenta de nuevo.', {
    code: 'LLAVE_NO_VALIDA',
  });
}

const esRepetida = (error: unknown): boolean =>
  error instanceof QueryFailedError && (error.driverError as { code?: string }).code === '23505';

function retoFirmado(respuesta: Record<string, unknown>): string | null {
  try {
    const { challenge } = decodeClientDataJSON((respuesta.response as { clientDataJSON: string }).clientDataJSON);
    return typeof challenge === 'string' ? challenge : null;
  } catch {
    return null;
  }
}
