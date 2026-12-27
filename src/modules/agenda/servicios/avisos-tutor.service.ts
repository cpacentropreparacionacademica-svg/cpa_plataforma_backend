import { Injectable } from '@nestjs/common';
import { AHORA } from './citas.lectura';
import type { Turno } from './motor-agenda.service';
import type { SesionAgenda } from './sesion-agenda.service';

/** Lo que hace falta de quien cambia la clase. */
type Quien = Pick<Turno, 'manager' | 'ahora'> & { sesion: Pick<SesionAgenda, 'idPersona'> };

/** Una clase con un tutor, antes o después del cambio. `inicio` y `fin`: `YYYY-MM-DDTHH:mm…`. */
export interface Lado {
  id: string;
  tutor: string | null;
  inicio: string;
  fin: string;
}
export interface Traspaso {
  antes: Lado;
  despues: Lado;
}
type Origen = 'CITA' | 'SESION';
type Tipo = 'CLASE_ASIGNADA' | 'CLASE_QUITADA';

const INSTANTE = `(${AHORA} AT TIME ZONE 'America/La_Paz')`;
const NOMBRE: Record<Origen, string> = {
  CITA: `SELECT c.id_cita::text AS id, m.nombre, e.nombre AS aula FROM servicios_educativos.cita c
           JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
           JOIN infraestructura.espacio e ON e.id_espacio = c.id_aula WHERE c.id_cita = $1`,
  SESION: `SELECT k.id_clase_curso::text AS id, v.nombre_version AS nombre,
                  CASE WHEN k.modalidad IS DISTINCT FROM 'Online' THEN e.nombre END AS aula
             FROM servicios_educativos.clase_curso k JOIN servicios_educativos.curso_version v USING (id_curso_version)
             LEFT JOIN infraestructura.espacio e ON e.id_espacio = k.id_aula WHERE k.id_clase_curso = $1`,
};
const recortar = (texto: string, largo: number) => (texto.length > largo ? `${texto.slice(0, largo - 1)}…` : texto);
const dia = (inicio: string) => `${inicio.slice(8, 10)}/${inicio.slice(5, 7)}`;

/** Lo que lee el tutor. Sin alumnos ni importes: puede verse en una pantalla bloqueada. */
export function redactarTraspaso(tipo: Tipo, nombre: string, aula: string | null, inicios: string[], empezo = false) {
  const [primera] = inicios;
  const ultima = inicios[inicios.length - 1];
  const recibe = tipo === 'CLASE_ASIGNADA';
  const cual = recortar(nombre, 80);
  const ya = recibe && empezo ? ' Ya empezó.' : '';
  if (inicios.length === 1) {
    const lugar = recibe && aula ? ` en ${recortar(aula, 60)}` : '';
    return {
      titulo: recibe ? 'Tienes una clase nueva' : 'Una clase ya no es tuya',
      texto: `${cual}${lugar}, el ${dia(primera)} a las ${primera.slice(11, 16)}.${recibe ? ya : ' La dará otro tutor.'}`,
    };
  }
  return {
    titulo: recibe ? `Tienes ${inicios.length} clases nuevas` : `${inicios.length} clases ya no son tuyas`,
    texto: `${cual}, del ${dia(primera)} al ${dia(ultima)}.${recibe ? ` La primera, a las ${primera.slice(11, 16)}.${ya}` : ' Las dará otro tutor.'}`,
  };
}

/**
 * Le avisa al tutor que recibe una clase y al que la deja, en la misma transacción del cambio: si el
 * cambio no se guarda, el aviso tampoco. El reloj lo envía al teléfono en su siguiente vuelta. Quien hizo
 * el cambio no recibe el suyo, ni se avisa de una clase que ya terminó.
 */
@Injectable()
export class AvisosTutorService {
  async avisar(turno: Quien, origen: Origen, traspasos: Traspaso[]): Promise<void> {
    const deVerdad = traspasos.filter(({ antes, despues }) => antes.tutor !== despues.tutor);
    if (!deVerdad.length) return;
    const lados: Array<[Tipo, Lado[]]> = [
      ['CLASE_QUITADA', deVerdad.map(({ antes }) => antes)],
      ['CLASE_ASIGNADA', deVerdad.map(({ despues }) => despues)],
    ];
    const personas = await this.personas(
      turno,
      lados.flatMap(([, suyos]) => suyos.flatMap(({ tutor }) => tutor ?? [])),
    );
    for (const [tipo, todos] of lados) {
      const porVenir = todos.filter(({ fin }) => fin > turno.ahora);
      for (const [tutor, persona] of personas) {
        const suyos = porVenir.filter((lado) => lado.tutor === tutor);
        if (suyos.length) await this.guardar(turno, origen, tipo, persona, suyos);
      }
    }
  }

  /** Con cuenta activa, menos quien hace el cambio. */
  private async personas({ manager, sesion }: Quien, tutores: string[]): Promise<Map<string, string>> {
    const filas = (await manager.query(
      `SELECT t.id_tutor::text AS tutor, t.id_persona::text AS persona
         FROM persona.persona_tutor t JOIN persona.persona_usuario u USING (id_persona)
        WHERE t.id_tutor = ANY ($1::bigint[]) AND t.id_persona <> $2
          AND lower(COALESCE(u.estado_registro, 'activo')) = 'activo' ORDER BY t.id_tutor`,
      [tutores, sesion.idPersona],
    )) as Array<{ tutor: string; persona: string }>;
    return new Map(filas.map(({ tutor, persona }) => [tutor, persona]));
  }

  private async guardar(
    { manager, ahora }: Quien,
    origen: Origen,
    tipo: Tipo,
    persona: string,
    lados: Lado[],
  ): Promise<void> {
    const ordenados = [...lados].sort((a, b) => a.inicio.localeCompare(b.inicio));
    const [{ id, inicio }] = ordenados;
    const [{ nombre, aula }] = (await manager.query(NOMBRE[origen], [id])) as Array<{ nombre: string; aula: string }>;
    const { titulo, texto } = redactarTraspaso(
      tipo,
      nombre,
      aula,
      ordenados.map((lado) => lado.inicio),
      inicio <= ahora,
    );
    const suya = origen === 'CITA' ? `/calendario?cita=${id}` : `/tutor/cursos/${id}`;
    // Con una ya empezada, a esa: es la que urge. `POR_AVISAR` la reconoce por aquí para no repetir que empieza.
    const alaClase = tipo === 'CLASE_ASIGNADA' && (lados.length === 1 || inicio <= ahora);
    const enlace = alaClase ? suya : `/calendario?fecha=${inicio.slice(0, 10)}`;
    await manager.query(
      `WITH nuevo AS (
         INSERT INTO servicios_educativos.aviso (id_persona, tipo, titulo, texto, enlace, creado, vence)
         VALUES ($1, $2, $3, $4, $5, ${INSTANTE}, ${INSTANTE} + interval '1 day') RETURNING id_aviso, id_persona)
       INSERT INTO servicios_educativos.aviso_envio (id_aviso, id_dispositivo, proximo)
       SELECT n.id_aviso, d.id_dispositivo, ${INSTANTE} FROM nuevo n JOIN servicios_educativos.aviso_dispositivo d USING (id_persona)`,
      [persona, tipo, titulo, texto, enlace],
    );
  }
}
