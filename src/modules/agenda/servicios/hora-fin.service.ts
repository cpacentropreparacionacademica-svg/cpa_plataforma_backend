import { Injectable } from '@nestjs/common';
import { conflicto, falta, regla } from '../agenda.errores';
import type { CerrarAgendaDto, CorregirAgendaDto } from '../dto/dictado.dto';
import type { EnLugar } from './dictado.service';
import type { Turno } from './motor-agenda.service';

export interface HoraDeFin {
  fin: string;
  /** La dijo el celular y no el servidor. */
  sinConfirmar: boolean;
  /** Solo si se cerró con otra hora que la anotada al tocar terminar. */
  correccion: { anotada: string; motivo: string } | null;
  /** Nadie la cerró a tiempo: estaba por regularizar. */
  tarde: boolean;
}

const FIN_REAL = 'hora_fin_real';
export const conSegundos = (momento: string) => (momento.length === 16 ? `${momento}:00` : momento);

/**
 * A qué hora terminó una clase. No decide el pago del tutor, que es por el tiempo programado, pero
 * ocupa su agenda: vale la primera vez que se tocó terminar, y otra solo con una corrección
 * explícita, que queda registrada con su motivo.
 */
@Injectable()
export class HoraFinService {
  /** Al abrir el cierre: la ya anotada o, si es la primera vez, la que se propone. */
  async alAbrir(turno: Turno, id: string, inicio: string): Promise<{ fin: string; programado: boolean }> {
    const programado = await this.siOlvidoCerrar(turno, id, turno.ahora);
    const fin = (await this.anotada(turno, id, inicio)) ?? programado ?? finValido(inicio, turno.ahora);
    return { fin, programado: fin === programado };
  }

  /**
   * Si al tocar terminar ya debía haber empezado otra clase del mismo tutor, esta se olvidó cerrar: su
   * fin programado. Si no, la siguiente quedaría sin poder registrarse. En los demás casos, nada: vale
   * la hora en que se tocó.
   */
  private async siOlvidoCerrar({ manager }: Turno, id: string, momento: string): Promise<string | null> {
    const [fila] = (await manager.query(
      `SELECT to_char(c.fin, 'YYYY-MM-DD"T"HH24:MI:SS') AS fin
         FROM servicios_educativos.cita c JOIN servicios_educativos.clase_por_hora k USING (id_clase)
        WHERE c.id_cita = $1 AND c.fin > k.hora_llegada AND c.fin < $2::timestamp AND EXISTS (
          SELECT 1 FROM servicios_educativos.agenda_ocupacion o
           WHERE o.tipo = 'TUTOR' AND o.id_recurso = c.id_tutor AND o.origen IN ('CITA', 'CURSO')
             AND lower(o.periodo) >= c.fin AND lower(o.periodo) <= $2::timestamp)`,
      [id, momento],
    )) as Array<{ fin: string }>;
    return fila?.fin ?? null;
  }

  /** La hora de una clase observada, corregida con su motivo. `null`: queda como estaba. */
  async alCorregir(
    turno: Turno,
    idClase: string | null,
    real: { inicio: string | null; fin: string | null },
    cuerpo: EnLugar<CorregirAgendaDto>,
  ): Promise<{ fin: string; anotada: string; motivo: string } | null> {
    if (!cuerpo.hora_fin_real) return null;
    const { inicio, fin: anotada } = real;
    if (!idClase || !inicio || !anotada) {
      throw regla('HORA_REAL_INVALIDA', FIN_REAL, 'Esta clase no se dictó: no tiene una hora de fin que corregir.');
    }
    const corregida = conSegundos(cuerpo.hora_fin_real);
    // La pantalla no muestra los segundos: reenviar la misma hora no la corrige.
    if (corregida.slice(0, 16) === anotada.slice(0, 16)) return null;
    const fin = this.exigirFin(turno, await this.limite(turno, inicio), inicio, corregida, FIN_REAL);
    const motivo = cuerpo.motivo_correccion ?? cuerpo.motivo_en_lugar;
    if (!motivo) throw faltaMotivo();
    const { manager, sesion } = turno;
    await manager.query(`SELECT set_config('cpa.agenda_motor', 'si', true)`);
    await manager.query(
      `UPDATE servicios_educativos.clase_por_hora SET hora_salida = $2, id_usuario_modificacion = $3 WHERE id_clase = $1`,
      [idClase, fin, sesion.idPersona],
    );
    await manager.query(`SELECT set_config('cpa.agenda_motor', '', true)`);
    return { fin, anotada, motivo };
  }

  /** Hasta cuándo pudo seguir en curso: su día o, si cruza la medianoche, lo máximo que dura una clase. */
  async limite({ manager }: Turno, inicio: string): Promise<string> {
    const [{ limite }] = (await manager.query(
      `SELECT to_char(servicios_educativos.fn_limite_de_la_clase($1::timestamp), 'YYYY-MM-DD"T"HH24:MI:SS') AS limite`,
      [inicio],
    )) as Array<{ limite: string }>;
    return limite;
  }

  async alCerrar(turno: Turno, id: string, inicio: string, cuerpo: EnLugar<CerrarAgendaDto>): Promise<HoraDeFin> {
    const limite = await this.limite(turno, inicio);
    return { ...(await this.horaDeFin(turno, id, inicio, limite, cuerpo)), tarde: turno.ahora > limite };
  }

  private async horaDeFin(
    turno: Turno,
    id: string,
    inicio: string,
    limite: string,
    cuerpo: EnLugar<CerrarAgendaDto>,
  ): Promise<Omit<HoraDeFin, 'tarde'>> {
    if (cuerpo.id_cierre) await this.exigirCierre(turno, id, cuerpo.id_cierre);
    const anotada = await this.anotada(turno, id, inicio);
    if (cuerpo.hora_fin_real) return this.corregida(turno, limite, inicio, anotada, cuerpo);

    const { hora_fin_dispositivo } = cuerpo;
    if (!cuerpo.id_cierre && hora_fin_dispositivo) {
      const tocado = this.exigirFin(turno, limite, inicio, conSegundos(hora_fin_dispositivo), 'hora_fin_dispositivo');
      const fin = (await this.siOlvidoCerrar(turno, id, tocado)) ?? tocado;
      // Sin señal se tocó antes de lo que alcanzó a saber el servidor.
      if (!anotada || fin < anotada) return { fin, sinConfirmar: true, correccion: null };
    }
    const fin =
      anotada ??
      (await this.siOlvidoCerrar(turno, id, turno.ahora)) ??
      (turno.ahora <= limite ? finValido(inicio, turno.ahora) : null);
    if (fin) return { fin, sinConfirmar: false, correccion: null };
    if (turno.sesion.soloLoMio) throw deOtroDia();
    throw falta(FIN_REAL, 'La clase quedó abierta de otro día: indica a qué hora terminó.');
  }

  exigirFin({ ahora }: Turno, limite: string, inicio: string, fin: string, field: string): string {
    if (fin > inicio && fin <= ahora && fin <= limite) return fin;
    throw regla(
      'HORA_REAL_INVALIDA',
      field,
      'La hora real de fin debe ser después del inicio, no en el futuro y dentro de lo que puede durar una clase.',
    );
  }

  /** El cierre que abrió esta persona y todavía no envió. */
  async exigirCierre({ manager, sesion }: Turno, id: string, idCierre: string): Promise<void> {
    const cierres = (await manager.query(
      `SELECT 1 FROM servicios_educativos.cita_cierre
        WHERE id_cierre = $1 AND id_cita = $2 AND id_usuario = $3 AND enviado IS NULL`,
      [idCierre, id, sesion.idPersona],
    )) as unknown[];
    if (!cierres.length) throw regla('REFERENCIA_INEXISTENTE', 'id_cierre', 'Vuelve a abrir el cierre de la clase.');
  }

  private corregida(
    turno: Turno,
    limite: string,
    inicio: string,
    anotada: string | null,
    { hora_fin_real, motivo_correccion, motivo_en_lugar }: EnLugar<CerrarAgendaDto>,
  ): Omit<HoraDeFin, 'tarde'> {
    const { sesion, ahora } = turno;
    if (sesion.soloLoMio && ahora > limite) throw deOtroDia();
    const fin = this.exigirFin(turno, limite, inicio, conSegundos(hora_fin_real as string), FIN_REAL);
    // El tutor que escribe la hora sin haber abierto el cierre también corrige: la de este envío.
    const previa = anotada ?? (sesion.soloLoMio ? finValido(inicio, ahora) : null);
    if (!previa || previa === fin) return { fin, sinConfirmar: false, correccion: null };
    const motivo = motivo_correccion ?? motivo_en_lugar;
    if (!motivo) throw faltaMotivo();
    return { fin, sinConfirmar: false, correccion: { anotada: previa, motivo } };
  }

  /** La primera de la clase, la haya anotado quien la haya anotado. Abrirlo otro día no cuenta. */
  private async anotada({ manager }: Turno, id: string, inicio: string): Promise<string | null> {
    const [{ hora }] = (await manager.query(
      `SELECT to_char(MIN(hora_fin), 'YYYY-MM-DD"T"HH24:MI:SS') AS hora
         FROM servicios_educativos.cita_cierre WHERE id_cita = $1 AND hora_fin <= servicios_educativos.fn_limite_de_la_clase($2::timestamp)`,
      [id, inicio],
    )) as Array<{ hora: string | null }>;
    return hora;
  }
}

const faltaMotivo = () => falta('motivo_correccion', 'Escribe por qué corriges la hora de fin.');
const deOtroDia = () =>
  conflicto('FECHA_PASADA', 'Esta clase quedó abierta de otro día. Pide a coordinación que la cierre.');

/** Iniciar y cerrar en el mismo segundo todavía es una clase: dura uno. */
export function finValido(inicio: string, fin: string): string {
  if (fin > inicio) return fin;
  return new Date(Date.parse(`${inicio}Z`) + 1000).toISOString().slice(0, 19);
}
