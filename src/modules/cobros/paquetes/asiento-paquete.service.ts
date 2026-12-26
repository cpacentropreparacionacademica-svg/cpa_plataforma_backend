import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';

/** Asientos de los paquetes de horas. Los importes van en centavos; las líneas en cero se omiten. */
@Injectable()
export class AsientoPaqueteService {
  constructor(private readonly asientos: AsientoService) {}

  async crear(
    manager: EntityManager,
    idPersona: string,
    datos: {
      fecha: string;
      tipo: string;
      glosa: string;
      alumno: string;
      movimientos: Array<{ id_cuenta: number; debe: number; haber: number }>;
    },
  ): Promise<string> {
    await manager.query(`SELECT set_config('cpa.paquete_motor', 'si', true)`);
    const { transaccion } = await this.asientos.crear(
      manager,
      {
        tipo_transaccion: 'GENERAL',
        sub_tipo_transaccion: datos.tipo,
        fecha_transaccion: datos.fecha,
        glosa: datos.glosa,
        id_cliente: datos.alumno,
      },
      datos.movimientos
        .filter(({ debe, haber }) => debe + haber > 0)
        .map(({ id_cuenta, debe, haber }) => ({ id_cuenta, debe: debe / 100, haber: haber / 100 })),
      idPersona,
    );
    await manager.query(`SELECT set_config('cpa.paquete_motor', '', true)`);
    return String(transaccion.id_transaccion);
  }
}
