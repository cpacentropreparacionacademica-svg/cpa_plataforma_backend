import { Injectable } from '@nestjs/common';
import { conflicto, falta, regla } from '../agenda.errores';
import type { CerrarAgendaDto } from '../dto/dictado.dto';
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
 * A qué hora terminó una clase. De ahí se paga al tutor: vale la primera vez que se tocó
 * terminar, y otra solo con una corrección explícita, que queda registrada con su motivo.
 */
@Injectable()
export class HoraFinService {
  /** Al abrir el cierre: la ya anotada o, si es la primera vez, la de ahora. */
  async alAbrir(turno: Turno, id: string, inicio: string): Promise<string> {
    return (await this.anotada(turno, id, inicio)) ?? finValido(inicio, turno.ahora);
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
      const fin = this.exigirFin(turno, limite, inicio, conSegundos(hora_fin_dispositivo), 'hora_fin_dispositivo');
      // Sin señal se tocó antes de lo que alcanzó a saber el servidor.
      if (!anotada || fin < anotada) return { fin, sinConfirmar: true, correccion: null };
    }
    const fin = anotada ?? (turno.ahora <= limite ? finValido(inicio, turno.ahora) : null);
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
    if (!motivo) throw falta('motivo_correccion', 'Escribe por qué corriges la hora de fin.');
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

const deOtroDia = () =>
  conflicto('FECHA_PASADA', 'Esta clase quedó abierta de otro día. Pide a coordinación que la cierre.');

/** Iniciar y cerrar en el mismo segundo todavía es una clase: dura uno. */
export function finValido(inicio: string, fin: string): string {
  if (fin > inicio) return fin;
  return new Date(Date.parse(`${inicio}Z`) + 1000).toISOString().slice(0, 19);
}
