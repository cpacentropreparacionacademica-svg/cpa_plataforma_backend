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
/** Las clases que se cancelan juntas, particulares y de curso. */
export type Canceladas = Partial<Record<Origen, Lado[]>>;
/** Se cancelan, se deshizo y vuelven, o su curso pasa a otros días. */
type Que = 'CANCELADAS' | 'VUELVEN' | 'OTROS_DIAS';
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
const VARIOS_NOMBRES = `SELECT m.nombre FROM servicios_educativos.cita c JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
   WHERE c.id_cita = ANY ($1::bigint[])
  UNION SELECT v.nombre_version FROM servicios_educativos.clase_curso k JOIN servicios_educativos.curso_version v USING (id_curso_version)
   WHERE k.id_clase_curso = ANY ($2::bigint[]) ORDER BY 1`;
const NOMBRES = 3;
const recortar = (texto: string, largo: number) => (texto.length > largo ? `${texto.slice(0, largo - 1)}…` : texto);
const enlaceDe = (origen: Origen, id: string) => (origen === 'CITA' ? `/calendario?cita=${id}` : `/tutor/cursos/${id}`);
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

/** Sigue siendo suya, a otra hora o en otro día. */
export function redactarMovida(nombre: string, movidas: Traspaso[], sumadas = 0, empezo = false) {
  const [{ antes, despues }] = movidas;
  const cual = recortar(nombre, 80);
  const mismoDia = movidas.every((una) => una.antes.inicio.slice(0, 10) === una.despues.inicio.slice(0, 10));
  const cambio = mismoDia ? 'de hora' : 'de día';
  const horas = ({ inicio, fin }: Lado) => `de ${inicio.slice(11, 16)} a ${fin.slice(11, 16)}`;
  const ahora = `el ${dia(despues.inicio)}, ${horas(despues)}`;
  const mas = sumadas ? ` Además, tienes ${sumadas === 1 ? 'una clase nueva' : `${sumadas} clases nuevas`}.` : '';
  if (movidas.length === 1) {
    const era = mismoDia ? horas(antes) : `el ${dia(antes.inicio)}, ${horas(antes)}`;
    return {
      titulo: `Tu clase cambió ${cambio}`,
      texto: `${cual}: ahora es ${ahora}. Antes era ${era}.${empezo ? ' Ya empezó.' : ''}${mas}`,
    };
  }
  return {
    titulo: `${movidas.length} clases tuyas cambiaron ${cambio}`,
    texto: `${cual}: la primera ahora es ${ahora}. Mira las demás en el calendario.${mas}`,
  };
}

/** Sin el motivo: puede hablar de un alumno. */
export function redactarCancelacion(nombres: string[], inicios: string[], que: Que) {
  const vuelven = que === 'VUELVEN';
  const [primera] = inicios;
  const [desde, hasta] = [dia(primera), dia(inicios[inicios.length - 1])];
  const vistos = nombres.slice(0, NOMBRES).map((nombre) => recortar(nombre, 60));
  const faltan = nombres.length - vistos.length;
  const cuales = faltan ? `${vistos.join(', ')} y ${faltan} más` : vistos.join(', ').replace(/, ([^,]*)$/, ' y $1');
  if (que === 'OTROS_DIAS') {
    const salen =
      inicios.length === 1 ? `la clase del ${desde}` : `las ${inicios.length} clases del ${desde} al ${hasta}`;
    return {
      titulo: 'Cambiaron los días de tu curso',
      texto: `${cuales}: ya no ${inicios.length === 1 ? 'va' : 'van'} ${salen}. Mira los días nuevos en el calendario.`,
    };
  }
  if (inicios.length === 1) {
    return {
      titulo: vuelven ? 'Tu clase cancelada sí se dará' : 'Se canceló una clase tuya',
      texto: `${cuales}, el ${desde} a las ${primera.slice(11, 16)}.`,
    };
  }
  return {
    titulo: vuelven
      ? `${inicios.length} clases canceladas sí se darán`
      : `Se cancelaron ${inicios.length} clases tuyas`,
    texto: `${cuales}, ${desde === hasta ? `el ${desde}` : `del ${desde} al ${hasta}`}.`,
  };
}

/** Una que no existía: nadie la deja. */
export const esNueva = (despues: Lado): Traspaso => ({ antes: { ...despues, tutor: null }, despues });

/** Al minuto: unas horas llegan con segundos y otras sin ellos. */
const seMovio = ({ antes, despues }: Traspaso) =>
  antes.inicio.slice(0, 16) !== despues.inicio.slice(0, 16) || antes.fin.slice(0, 16) !== despues.fin.slice(0, 16);

/**
 * Le avisa al tutor que recibe una clase, al que la deja y al que la conserva a otra hora, en la misma transacción del cambio: si el
 * cambio no se guarda, el aviso tampoco. El reloj lo envía al teléfono en su siguiente vuelta. Quien hizo
 * el cambio no recibe el suyo, ni se avisa de una clase que ya terminó.
 */
@Injectable()
export class AvisosTutorService {
  async avisar(turno: Quien, origen: Origen, traspasos: Traspaso[]): Promise<void> {
    const deVerdad = traspasos.filter(({ antes, despues }) => antes.tutor !== despues.tutor);
    const movidas = traspasos.filter((uno) => uno.antes.tutor === uno.despues.tutor && seMovio(uno));
    // A quien le mueven unas y le dan otras se le dice todo junto.
    const yaSabe = await this.avisarMovidas(turno, origen, movidas, deVerdad);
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
        if (suyos.length && !(tipo === 'CLASE_ASIGNADA' && yaSabe.has(tutor)))
          await this.guardar(turno, origen, tipo, persona, suyos);
      }
    }
  }

  /** Clases recién creadas: para su tutor son nuevas. */
  avisarNuevas(turno: Quien, origen: Origen, clases: Lado[]): Promise<void> {
    return this.avisar(turno, origen, clases.map(esNueva));
  }

  /** Devuelve los tutores avisados. */
  private async avisarMovidas(
    turno: Quien,
    origen: Origen,
    movidas: Traspaso[],
    recibidas: Traspaso[],
  ): Promise<Set<string>> {
    // Corregir la hora de una que ya terminó no le cambia nada a nadie. Si estaba por darse, sí: ya no la espera.
    const suyas = movidas
      .filter(({ antes, despues }) => antes.fin > turno.ahora || despues.fin > turno.ahora)
      .sort((a, b) => a.despues.inicio.localeCompare(b.despues.inicio));
    const personas = await this.personas(
      turno,
      suyas.flatMap(({ despues }) => despues.tutor ?? []),
    );
    for (const [tutor, persona] of personas) {
      const deEl = suyas.filter(({ despues }) => despues.tutor === tutor);
      const [{ id, inicio, fin: termina }] = deEl.map(({ despues }) => despues);
      const [{ nombre }] = (await turno.manager.query(NOMBRE[origen], [id])) as Array<{ nombre: string }>;
      const sumadas = recibidas.filter(({ despues: { tutor: de, fin } }) => de === tutor && fin > turno.ahora).length;
      await this.escribir(turno, persona, {
        tipo: 'CLASE_MOVIDA',
        enlace: deEl.length === 1 ? enlaceDe(origen, id) : `/calendario?fecha=${inicio.slice(0, 10)}`,
        ...redactarMovida(nombre, deEl, sumadas, inicio <= turno.ahora && termina > turno.ahora),
      });
    }
    return new Set(personas.keys());
  }

  /** Un solo aviso por tutor, aunque un paro cancele clases particulares y de curso. */
  async avisarCancelacion(turno: Quien, clases: Canceladas, que: Que = 'CANCELADAS'): Promise<void> {
    const todas = (Object.entries(clases) as Array<[Origen, Lado[]]>)
      .flatMap(([origen, lados]) => lados.map((lado) => ({ ...lado, origen })))
      .filter(({ fin }) => fin > turno.ahora)
      .sort((a, b) => a.inicio.localeCompare(b.inicio));
    const personas = await this.personas(
      turno,
      todas.flatMap(({ tutor }) => tutor ?? []),
    );
    for (const [tutor, persona] of personas) {
      const suyas = todas.filter((clase) => clase.tutor === tutor);
      const de = (cual: Origen) => suyas.filter(({ origen }) => origen === cual).map(({ id }) => id);
      const nombres = (await turno.manager.query(VARIOS_NOMBRES, [de('CITA'), de('SESION')])) as Array<{
        nombre: string;
      }>;
      await this.escribir(turno, persona, {
        tipo: que === 'VUELVEN' ? 'CLASE_REPUESTA' : 'CLASE_CANCELADA',
        enlace: `/calendario?fecha=${suyas[0].inicio.slice(0, 10)}`,
        ...redactarCancelacion(
          nombres.map(({ nombre }) => nombre),
          suyas.map(({ inicio }) => inicio),
          que,
        ),
      });
    }
  }

  /** Tutores en funciones y con cuenta activa, menos quien hace el cambio. */
  private async personas({ manager, sesion }: Quien, tutores: string[]): Promise<Map<string, string>> {
    if (!tutores.length) return new Map();
    const filas = (await manager.query(
      `SELECT t.id_tutor::text AS tutor, t.id_persona::text AS persona
         FROM persona.persona_tutor t JOIN persona.persona_usuario u USING (id_persona)
        WHERE t.id_tutor = ANY ($1::bigint[]) AND t.id_persona <> $2 AND t.estado_registro IS NOT FALSE
          AND lower(COALESCE(u.estado_registro, 'activo')) = 'activo' ORDER BY t.id_tutor`,
      [tutores, sesion.idPersona],
    )) as Array<{ tutor: string; persona: string }>;
    return new Map(filas.map(({ tutor, persona }) => [tutor, persona]));
  }

  private async guardar(turno: Quien, origen: Origen, tipo: Tipo, persona: string, lados: Lado[]): Promise<void> {
    const { manager, ahora } = turno;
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
    // Con una ya empezada, a esa: es la que urge. `POR_AVISAR` la reconoce por aquí para no repetir que empieza.
    const alaClase = tipo === 'CLASE_ASIGNADA' && (lados.length === 1 || inicio <= ahora);
    const enlace = alaClase ? enlaceDe(origen, id) : `/calendario?fecha=${inicio.slice(0, 10)}`;
    await this.escribir(turno, persona, { tipo, titulo, texto, enlace });
  }

  /** En la bandeja y en la cola de sus equipos. */
  private async escribir(
    { manager }: Quien,
    persona: string,
    { tipo, titulo, texto, enlace }: { tipo: string; titulo: string; texto: string; enlace: string },
  ): Promise<void> {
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
