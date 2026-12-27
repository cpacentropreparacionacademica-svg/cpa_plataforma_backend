import { Injectable } from '@nestjs/common';
import { aCentavos, porcentajeDe } from '../../agenda/dominio/dinero';
import { ReglasService } from '../../agenda/servicios/reglas.service';
import type { Db } from '../cobros.comun';

/** Cuánto más se le puede rebajar de una deuda sin que otra persona lo autorice. En centavos. */
@Injectable()
export class LimiteDeRebaja {
  constructor(private readonly reglas: ReglasService) {}

  /** Sobre el importe original del documento, y contando lo que ya se le rebajó. */
  async de(db: Db, idPartida: string, fecha: string, sinCobro?: string): Promise<{ permitida: number }> {
    const [{ rebaja_maxima_porcentaje: porcentaje }, [base]] = await Promise.all([
      this.reglas.vigente(db, fecha),
      db.query(
        `SELECT original::numeric(12,2)::text, rebajado::numeric(12,2)::text FROM contabilidad.fn_base_de_rebaja($1, $2)`,
        [idPartida, sinCobro ?? null],
      ) as Promise<Array<{ original: string; rebajado: string }>>,
    ]);
    const tope = porcentajeDe(aCentavos(base?.original), Number(porcentaje));
    return { permitida: Math.max(tope - aCentavos(base?.rebajado), 0) };
  }
}
