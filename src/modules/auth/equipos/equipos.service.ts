import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { EntityManager } from 'typeorm';
import { RegistroAuditoriaService } from '../../../common/auditoria/registro-auditoria.service';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { GrantPolicyService } from '../../../common/services/grant-policy.service';
import { OpaqueSessionService } from '../../../common/services/opaque-session.service';
import type { AuthUser } from '../../../common/types/auth-user.type';
import { generateOpaqueToken, safeCompare, sha256 } from '../../../common/utils/crypto.util';
import { getPositiveInteger } from '../../../config/runtime-config.util';
import { AuthRepository } from '../auth.repository';
import { LoginThrottleService } from '../login-throttle.service';
import { SesionAbiertaService } from '../sesion-abierta.service';
import { type CredencialLeida, leerCredencial, nuevaCredencial } from './credencial';
import { EquiposRepository } from './equipos.repository';

/** Desde que se escribió la clave. */
const MINUTOS_CLAVE_RECIENTE = 10;
/** Lo que la credencial anterior sigue valiendo, por si la respuesta se perdió. */
const MINUTOS_ANTERIOR = 2;
/** Respuestas distintas que se dan a una misma credencial repetida. */
const MAXIMO_REPETIDAS = 5;
const PERMISO_AJENO = 'SISTEMA.USUARIOS.RESET_PASSWORD';

export interface Origen {
  ip?: string | null;
  userAgent?: string | null;
}

/** Volver a entrar desde un equipo conocido. La credencial no se guarda, no se audita y no se registra. */
@Injectable()
export class EquiposService {
  constructor(
    private readonly equipos: EquiposRepository,
    private readonly usuarios: AuthRepository,
    private readonly sesiones: OpaqueSessionService,
    private readonly throttle: LoginThrottleService,
    private readonly auditoria: RegistroAuditoriaService,
    private readonly grants: GrantPolicyService,
    private readonly sesion: SesionAbiertaService,
    private readonly config: ConfigService,
  ) {}

  async registrar({ idPersona, id_sesion }: AuthUser, nombre: string) {
    const nueva = nuevaCredencial();
    return this.equipos.transaccion(async (db) => {
      const { vence } = await this.alta(db, { idPersona, id_sesion }, nombre, nueva);
      return { credencial: nueva.credencial, vence };
    });
  }

  /** Un equipo nuevo de quien acaba de escribir su clave, sea de la app o del navegador. */
  async alta(
    db: EntityManager,
    actor: Pick<AuthUser, 'idPersona' | 'id_sesion'>,
    nombre: string,
    { selectorHash, hash }: Pick<CredencialLeida, 'selectorHash' | 'hash'>,
  ): Promise<{ id: string; vence: Date }> {
    const { vence, huella } = await this.exigirClaveReciente(db, actor);
    const id = await this.equipos.crear(db, {
      idPersona: actor.idPersona,
      nombre: nombre.trim(),
      selectorHash,
      hash,
      huella: huella ?? sha256(generateOpaqueToken(32)),
      vence,
    });
    return { id, vence };
  }

  /** Deja bloqueada la cuenta. `vence` se cuenta desde que escribió la clave. */
  async exigirClaveReciente(db: EntityManager, { idPersona, id_sesion }: Pick<AuthUser, 'idPersona' | 'id_sesion'>) {
    const dias = getPositiveInteger(this.config, 'EQUIPO_CONFIANZA_DIAS', 30);
    const activa = await this.equipos.bloquearCuenta(db, idPersona);
    const sesion = activa && (await this.equipos.sesionConClave(db, id_sesion, idPersona, MINUTOS_CLAVE_RECIENTE, dias));
    if (sesion) return sesion;
    throw new ErrorNegocio(HttpStatus.FORBIDDEN, 'Escribe tu clave otra vez para activar el ingreso con el rostro.', {
      code: 'CLAVE_RECIENTE',
    });
  }

  async ingresar(credencial: string, origen: Origen, response: Response) {
    const leida = leerCredencial(credencial);
    const idPersona = leida && (await this.equipos.personaDe(leida.selectorHash));
    // Quien trae el selector ya tuvo la credencial: su cupo no depende de la conexión, como en el login.
    const intento = await this.throttle.reserveLogin({
      ip: origen.ip,
      identifier: `equipo:${idPersona ?? (leida?.selector || 'sin-forma')}`,
      knownDeviceToken: idPersona ? leida.selector : undefined,
    });
    // Nada se lanza dentro: revocar tiene que quedar guardado aunque el ingreso se niegue.
    const abierta = idPersona ? await this.equipos.transaccion((db) => this.usar(db, idPersona, leida, origen)) : null;
    const usuario = abierta && idPersona ? await this.usuarios.getUserByIdPersona(idPersona) : null;
    if (!abierta || !usuario) {
      await this.auditoria.evento('INGRESO_FALLIDO', 'persona.persona_usuario', idPersona);
      throw new ErrorNegocio(HttpStatus.UNAUTHORIZED, 'Entra con tu clave en este equipo.', { code: 'EQUIPO_NO_VALIDO' });
    }
    await this.throttle.loginSucceeded(intento);
    this.sesion.ponerCookie(response, abierta.token);
    const datos = await this.sesion.datos(usuario, abierta.session, abierta.token);
    return { success: true, message: 'Login exitoso.', data: { ...datos, credencial: abierta.credencial } };
  }

  listar({ idPersona, id_sesion }: AuthUser) {
    return this.equipos.listar(idPersona, id_sesion);
  }

  async listarDe(actor: AuthUser, idPersona: string) {
    await this.grants.assertCanManageAccount(actor.idPersona, idPersona);
    return this.equipos.listar(idPersona, actor.id_sesion);
  }

  /** El propio, o el de otra persona a quien se le podría asignar una clave. */
  async quitar(actor: AuthUser, id: string) {
    const equipo = /^[1-9]\d{0,17}$/.test(id) ? await this.equipos.buscar(id) : null;
    if (!equipo || !(await this.puedeQuitar(actor, equipo.id_persona))) {
      throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'Ese equipo ya no está en la lista.', { code: 'NO_ENCONTRADO' });
    }
    await this.equipos.transaccion(async (db) => {
      await this.equipos.bloquearCuenta(db, equipo.id_persona);
      const { id_persona, huella } = await this.equipos.bloquearEquipo(db, equipo.selector_hash);
      await this.equipos.revocar(db, id, 'QUITADO');
      await this.equipos.cerrarSesiones(db, id_persona, huella, actor.id_sesion);
    });
    return { quitado: true };
  }

  private async puedeQuitar(actor: AuthUser, idPersona: string): Promise<boolean> {
    if (idPersona === actor.idPersona) return true;
    const permisos = await this.usuarios.getEffectivePermissionsByIdPersona(actor.idPersona);
    if (!permisos.some(({ codigo }) => codigo === PERMISO_AJENO)) return false;
    await this.grants.assertCanManageAccount(actor.idPersona, idPersona);
    return true;
  }

  private async usar(db: EntityManager, idPersona: string, { selector, selectorHash, hash }: CredencialLeida, origen: Origen) {
    const claveHash = await this.equipos.bloquearCuenta(db, idPersona);
    const equipo = await this.equipos.bloquearEquipo(db, selectorHash);
    if (!claveHash || !equipo?.vigente) return null;

    const nueva = nuevaCredencial(selector);
    if (equipo.actuales.some((actual) => safeCompare(actual, hash))) {
      await this.equipos.rotar(db, equipo.id, hash, nueva.hash, MINUTOS_ANTERIOR);
    } else if (equipo.anterior_vale && safeCompare(equipo.anterior, hash)) {
      if (equipo.actuales.length >= MAXIMO_REPETIDAS) return null;
      await this.equipos.agregarActual(db, equipo.id, nueva.hash);
    } else {
      // Ya se había cambiado: hay dos copias y no se sabe cuál es la del dueño.
      await this.equipos.revocar(db, equipo.id, 'CREDENCIAL_REPETIDA');
      await this.equipos.cerrarSesiones(db, idPersona, equipo.huella);
      return null;
    }
    const creada = await this.sesiones.createSession(
      { idPersona, verifiedPasswordHash: claveHash, huellaEquipo: equipo.huella, tipo: 'EQUIPO', ...origen },
      db,
    );
    return creada && { ...creada, credencial: nueva.credencial };
  }
}
