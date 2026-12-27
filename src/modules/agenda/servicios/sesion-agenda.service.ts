import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import { AlcanceTutor, exigirAlcance } from '../../../common/propiedad/alcance-tutor';
import type { AuthUser } from '../../../common/types/auth-user.type';

export type Db = Pick<EntityManager, 'query'>;

/** Quién usa la agenda y por qué puerta entró. */
export interface SesionAgenda {
  idPersona: string;
  /** Su ficha de tutor, si tiene. */
  idTutor: string | null;
  /** `true` por `/api/tutor`: solo existe lo suyo, tenga los permisos que tenga. */
  soloLoMio: boolean;
  puede(permiso: string): boolean;
}

/**
 * Quien actúa cuando no hay nadie: el reloj. Ve todo y no tiene permisos. Su «0» no se escribe en
 * ninguna fila: lo que hace queda sin autor (`autorDe`).
 */
export const SISTEMA: SesionAgenda = { idPersona: '0', idTutor: null, soloLoMio: false, puede: () => false };
export const autorDe = (sesion: SesionAgenda): string | null => (sesion === SISTEMA ? null : sesion.idPersona);

@Injectable()
export class SesionAgendaService {
  constructor(private readonly dataSource: DataSource) {}

  async deTutor(usuario: AuthUser | undefined, alcance: AlcanceTutor): Promise<SesionAgenda> {
    const { idPersona, idTutor } = exigirAlcance(alcance);
    return { idPersona, idTutor, soloLoMio: true, puede: await this.permisos(usuario, idPersona) };
  }

  async deAgenda(usuario: AuthUser | undefined): Promise<SesionAgenda> {
    const idPersona = String(usuario?.idPersona);
    const [puede, [ficha]] = await Promise.all([
      this.permisos(usuario, idPersona),
      this.dataSource.query(
        `SELECT id_tutor FROM persona.persona_tutor WHERE id_persona = $1 AND estado_registro IS NOT FALSE`,
        [idPersona],
      ) as Promise<Array<{ id_tutor: string }>>,
    ]);
    return { idPersona, idTutor: ficha ? String(ficha.id_tutor) : null, soloLoMio: false, puede };
  }

  private async permisos(usuario: AuthUser | undefined, idPersona: string) {
    const cuenta = await leerCuentaDeAcceso(this.dataSource, idPersona);
    const todo = cuenta.superUsuario || usuario?.es_super_usuario === true;
    return (permiso: string) => todo || cuenta.permisos.has(permiso);
  }
}
