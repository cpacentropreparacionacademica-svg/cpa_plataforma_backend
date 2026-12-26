import { RequestMethod, Type } from '@nestjs/common';
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { AUTHENTICATED_ONLY_KEY } from '../../src/common/decorators/authenticated-only.decorator';
import { IS_PUBLIC_KEY } from '../../src/common/decorators/public.decorator';
import { REQUIRE_PERMISSION_KEY } from '../../src/common/decorators/require-permission.decorator';
import { RESOURCE_MODULE_KEY } from '../../src/common/decorators/resource-module.decorator';
import { SOLO_LO_MIO_KEY } from '../../src/common/propiedad/solo-lo-mio.decorator';
import { RESOURCES } from '../../src/modules/resource-registry';

type Handler = (...parameters: unknown[]) => unknown;

export interface Ruta {
  metodo: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Sin el prefijo `api/`. En las del CRUD, ya con el recurso puesto. */
  ruta: string;
  publica: boolean;
  soloSesion: boolean;
  soloLoMio: boolean;
  permiso?: string;
}

/** Todos los controladores que cuelgan de un módulo, siguiendo los imports. */
export function controladoresDe(modulo: unknown, vistos = new Set<unknown>()): Type[] {
  const destino = (modulo as { module?: unknown })?.module ?? modulo;
  if (typeof destino !== 'function' || vistos.has(destino)) return [];
  vistos.add(destino);
  const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, destino) ?? []) as unknown[];
  const controladores = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, destino) ?? []) as Type[];
  return [...controladores, ...imports.flatMap((item) => controladoresDe(item, vistos))];
}

/** Cada ruta que atiende la API y cómo se autoriza, leído de los propios controladores. */
export function rutasDe(modulo: unknown): Ruta[] {
  const reflector = new Reflector();
  return controladoresDe(modulo).flatMap((controlador) =>
    Object.getOwnPropertyNames(controlador.prototype).flatMap((nombre) => {
      const handler = (controlador.prototype as Record<string, Handler>)[nombre];
      if (nombre === 'constructor' || typeof handler !== 'function') return [];
      const parcial = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      if (parcial === undefined) return [];
      const leer = <T>(clave: string) => reflector.getAllAndOverride<T | undefined>(clave, [handler, controlador]);
      const metodo = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number].toLowerCase();
      const base = String(Reflect.getMetadata(PATH_METADATA, controlador) ?? '');
      const ruta = [base, parcial].map((parte) => parte.replace(/^\/|\/$/g, '')).filter(Boolean);
      const comun = {
        metodo: metodo as Ruta['metodo'],
        publica: Boolean(leer(IS_PUBLIC_KEY)),
        soloSesion: Boolean(leer(AUTHENTICATED_ONLY_KEY)),
        soloLoMio: Boolean(leer(SOLO_LO_MIO_KEY)),
      };
      const completa = ruta.join('/');
      const permiso = leer<string>(REQUIRE_PERMISSION_KEY);
      const moduloCrud = leer<string>(RESOURCE_MODULE_KEY);
      if (permiso !== undefined || !moduloCrud || !completa.includes(':resourcePath')) {
        return [{ ...comun, ruta: completa, permiso }];
      }
      const accion = metodo === 'post' ? 'create' : metodo === 'get' ? 'read' : 'update';
      return RESOURCES.filter(({ routeModule }) => routeModule === moduloCrud).map((recurso) => ({
        ...comun,
        ruta: completa.replace(':resourcePath', recurso.routePath),
        permiso: recurso.permissions?.[accion],
      }));
    }),
  );
}
