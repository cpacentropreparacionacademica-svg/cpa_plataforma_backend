import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GUARDAR, INSTANTE, POR_AVISAR, RETIRAR, VIGENTES } from './avisos.sql';
import { guardarPromesa, promesasPorAvisar, RETIRAR_PROMESAS } from './promesas';
import { enlaceDe, PorAvisar, redactar } from './textos';

const SE_GUARDAN = "interval '90 days'";
type Vigente = Omit<PorAvisar, 'vence'> & { id: string; titulo: string; texto: string; enlace: string };
const REPETIDO = '23505';

/** Compara la agenda con lo ya avisado y escribe lo que falta en la bandeja y en la cola. */
@Injectable()
export class GenerarAvisosService {
  private readonly logger = new Logger(GenerarAvisosService.name);

  constructor(private readonly dataSource: DataSource) {}

  /**
   * Lo que dejó de ser cierto: la clase se movió, se canceló, o lo pendiente ya se hizo. El aviso que
   * sigue en pie se escribe con lo que queda y como está ahora. No suena otra vez: solo cambia su texto.
   */
  async corregir(): Promise<void> {
    await this.dataSource.query(RETIRAR);
    await this.dataSource.query(RETIRAR_PROMESAS);
    for (const aviso of (await this.dataSource.query(VIGENTES)) as Vigente[]) {
      const { titulo, texto } = redactar(aviso);
      const enlace = enlaceDe(aviso);
      if (titulo === aviso.titulo && texto === aviso.texto && enlace === aviso.enlace) continue;
      await this.dataSource.query(
        `UPDATE servicios_educativos.aviso SET titulo = $2, texto = $3, enlace = $4 WHERE id_aviso = $1`,
        [aviso.id, titulo, texto, enlace],
      );
    }
  }

  async generar(seguir: () => boolean = () => true): Promise<number> {
    let creados = 0;
    for (const aviso of (await this.dataSource.query(POR_AVISAR)) as PorAvisar[]) {
      if (!seguir()) break;
      if (await this.guardar(aviso)) creados += 1;
    }
    for (const promesa of await promesasPorAvisar(this.dataSource)) {
      if (!seguir()) break;
      if (await this.intentar('PROMESA_VENCE', () => guardarPromesa(this.dataSource, promesa))) creados += 1;
    }
    return creados;
  }

  /** Los de hace tres meses ya no le sirven a nadie. */
  async purgar(): Promise<void> {
    await this.dataSource.query(`DELETE FROM servicios_educativos.aviso WHERE creado < ${INSTANTE} - ${SE_GUARDAN}`);
  }

  /** Una sola sentencia por aviso: si uno falla, los demás salen y ese se intenta en la vuelta siguiente. */
  private guardar(aviso: PorAvisar): Promise<boolean> {
    const { titulo, texto } = redactar(aviso);
    const { id_persona, tipo, vence, hora, clases } = aviso;
    return this.intentar(tipo, () =>
      this.dataSource.query(GUARDAR, [
        ...[id_persona, tipo, titulo, texto, enlaceDe(aviso)],
        ...[vence, hora, JSON.stringify(clases)],
      ]),
    );
  }

  private async intentar(tipo: string, escribir: () => Promise<unknown>): Promise<boolean> {
    try {
      await escribir();
      return true;
    } catch (error) {
      // Repetido: otro servidor lo escribió en este instante. Es lo que se quería.
      if ((error as { code?: string }).code !== REPETIDO) {
        this.logger.warn(`No se guardó un aviso ${tipo}: ${(error as Error).message}`);
      }
      return false;
    }
  }
}
