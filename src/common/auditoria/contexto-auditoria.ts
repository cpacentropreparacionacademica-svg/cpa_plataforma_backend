import { AsyncLocalStorage } from 'async_hooks';
import { Request } from 'express';
import { DataSource } from 'typeorm';
import type { AuthUser } from '../types/auth-user.type';

/** Quién está detrás de lo que se escriba. Lo leen los triggers de la migración 050. */
interface ContextoAuditoria {
  solicitud?: string;
  operacion?: string;
  ip?: string;
  dispositivo?: string;
  idUsuario?: string;
  usuario?: string | null;
  idSesion?: string;
}

const almacen = new AsyncLocalStorage<{ json: string; datos: ContextoAuditoria }>();

/** Abre el contexto de una petición; todo lo que ocurra dentro de `siguiente` lo comparte. */
export function conContextoDePeticion(request: Request, siguiente: () => void): void {
  const datos: ContextoAuditoria = {
    solicitud: request.requestId,
    // Sin los parámetros de consulta: pueden llevar nombres o correos buscados.
    operacion: `${request.method} ${(request.originalUrl ?? '').split('?')[0]}`.slice(0, 200),
    ip: request.ip,
    dispositivo: request.header('user-agent')?.slice(0, 200),
  };
  almacen.run({ json: JSON.stringify(datos), datos }, siguiente);
}

/** Lo que hace el servidor por su cuenta: queda como hecho por el sistema, nunca por una persona. */
export function conContextoDelSistema<T>(operacion: string, trabajo: () => Promise<T>): Promise<T> {
  const datos: ContextoAuditoria = { operacion, usuario: 'sistema' };
  return almacen.run({ json: JSON.stringify(datos), datos }, trabajo);
}

/** Lo llama el guard de sesión: la identidad sale de la sesión, nunca de lo que se envía. */
export function identificarEnAuditoria(usuario: AuthUser): void {
  const actual = almacen.getStore();
  if (!actual) return;
  Object.assign(actual.datos, {
    idUsuario: usuario.idPersona,
    usuario: usuario.nombre_usuario,
    idSesion: usuario.id_sesion,
  });
  actual.json = JSON.stringify(actual.datos);
}

interface ClientePg {
  query(texto: string, valores: unknown[]): Promise<unknown>;
}
type AlConectar = (error: Error | undefined, cliente?: ClientePg, liberar?: (error?: Error) => void) => void;
interface PoolPg {
  connect(alConectar?: AlConectar): unknown;
}

/**
 * Declara el contexto en cada conexión justo antes de prestarla. Es el único punto por el
 * que pasa toda consulta, con o sin transacción, así que ningún servicio puede olvidarlo.
 */
export function declararContextoEnConexiones(dataSource: DataSource): void {
  const pool = (dataSource.driver as unknown as { master: PoolPg }).master;
  const conectar = pool.connect.bind(pool) as (alConectar: AlConectar) => void;
  const ultimo = new WeakMap<ClientePg, string>();

  const prestar = (alConectar: AlConectar): void => {
    const contexto = almacen.getStore()?.json ?? '';
    conectar((error, cliente, liberar) => {
      if (error || !cliente || !liberar) return alConectar(error, cliente, liberar);
      if ((ultimo.get(cliente) ?? '') === contexto) return alConectar(undefined, cliente, liberar);
      cliente.query(`SELECT set_config('cpa.contexto', $1, false)`, [contexto]).then(
        () => {
          ultimo.set(cliente, contexto);
          alConectar(undefined, cliente, liberar);
        },
        (fallo: Error) => {
          // Una conexión sin contexto atribuiría el cambio a otra persona: se descarta.
          liberar(fallo);
          alConectar(fallo);
        },
      );
    });
  };

  pool.connect = (alConectar?: AlConectar) => {
    if (alConectar) return prestar(alConectar);
    return new Promise((resolve, reject) => {
      prestar((error, cliente) => (error ? reject(error) : resolve(cliente)));
    });
  };
}
