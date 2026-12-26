import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { DineroService, Linea } from './dinero.service';
import { Cuerpo } from './dominio/cuerpo';

export type TipoDeuda = 'PRESTAMO' | 'PROVEEDOR';
/** En centavos. */
export interface PartesDeCuota {
  capital: number;
  interes: number;
  cargos: number;
}

export const tipoDeDeuda = (cuerpo: Cuerpo): TipoDeuda =>
  cuerpo.opcionObligatoria('tipo', ['PRESTAMO', 'PROVEEDOR'], 'Elige si es un préstamo o algo que se compró.');

/** Las cuentas de una deuda. Se fijan al registrarla: cambiarlas después no parte su saldo. */
@Injectable()
export class CuentasDeudaService {
  constructor(private readonly dinero: DineroService) {}

  /** Dónde se anota lo que se debe y dónde lo que se va pagando de capital. */
  async de(manager: EntityManager, tipo: TipoDeuda) {
    if (tipo === 'PROVEEDOR') {
      const pasivo = await this.dinero.cuenta(manager, 'PASIVO_PROVEEDORES');
      return { pasivo, amortizacion: pasivo };
    }
    return {
      pasivo: await this.dinero.cuenta(manager, 'PASIVO_PRESTAMOS'),
      amortizacion: await this.dinero.cuenta(manager, 'PASIVO_PRESTAMOS_AMORTIZACION'),
    };
  }

  /** Capital, interés y cargos de una cuota, cada uno en su cuenta. */
  async lineasDeCuota(manager: EntityManager, amortizacion: number, partes: PartesDeCuota): Promise<Linea[]> {
    return [
      { cuenta: amortizacion, debe: partes.capital },
      { cuenta: await this.dinero.cuenta(manager, 'GASTO_INTERESES_DEUDA'), debe: partes.interes },
      { cuenta: await this.dinero.cuenta(manager, 'GASTO_CARGOS_DEUDA'), debe: partes.cargos },
    ];
  }
}
