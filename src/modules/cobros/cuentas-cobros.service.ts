import { HttpStatus, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import type { AsientoMovimiento } from '../../common/utils/accounting.util';
import { CuentasEstudianteService } from '../contabilidad/parte-clases/cuentas-estudiante.service';
import type { Db } from './cobros.comun';
import type { Concepto, LineaAsiento } from './dominio/asiento-declaracion';

export interface Cuenta {
  codigo: string;
  nombre: string;
}
export type CuentasDeCobro = Record<Concepto, Cuenta | null>;

/** La configuración que el contador puede cambiar en «Cuentas operativas». */
export const CONFIGURACION = {
  CAJA: 'CANAL_COBRO_EFECTIVO',
  BANCO_QR: 'CANAL_COBRO_QR',
  DESCUENTO: 'INGRESO_DESCUENTO_CLASE',
  INGRESO: 'INGRESO_CLASE_POR_HORA',
  INGRESO_CURSO: 'INGRESO_MATRICULA_CURSO',
  SOBRANTE: 'INGRESO_SOBRANTE_CAJA',
  TRANSFERENCIA: 'CANAL_PAGO_TRANSFERENCIA',
  VENCIDO: 'INGRESO_PAQUETE_VENCIDO',
  HONORARIO: 'GASTO_HONORARIO_TUTOR',
  INCOBRABLE: 'INCOBRABLES',
  RECUPERACION: 'RECUPERACION_INCOBRABLES',
  OTRO_INGRESO: 'INGRESO_OTROS_COBROS',
  SALDO_ANTERIOR: 'SALDO_ANTERIOR_CXC',
} as const;
type Operativa = keyof typeof CONFIGURACION;

/** Grupos del plan bajo los que cada alumno o tutor tiene su subcuenta. */
const GRUPO = {
  PAQUETE: { codigo: '2.1.06', letra: 'E' },
  /** Lo que pagó de más: el centro se lo debe. */
  SALDO_A_FAVOR: { codigo: '2.1.07', letra: 'E' },
  /** Lo que un asiento manual dejó a favor en su cuenta por cobrar. */
  SALDO_EN_DEUDA: { codigo: '1.1.02.01', letra: 'E' },
  CXC_ALUMNO: { codigo: '1.1.02.01', letra: 'E' },
  CXC_TUTOR: { codigo: '1.1.02.02', letra: 'T' },
  CXP_TUTOR: { codigo: '2.1.03', letra: 'T' },
} as const;
export type Subcuenta = keyof typeof GRUPO;

/** Las que no abre la ficha de la persona: nacen con su primer movimiento. */
const SUBCUENTA = {
  SALDO_A_FAVOR: { entidad: 'ESTUDIANTE_A_FAVOR', columna: 'id_persona_estudiante', etiqueta: 'Saldo a favor alumno' },
  CXC_TUTOR: { entidad: 'TUTOR_CXC', columna: 'id_persona_tutor', etiqueta: 'Efectivo por entregar tutor' },
  CXP_TUTOR: { entidad: 'TUTOR_CXP', columna: 'id_persona_tutor', etiqueta: 'CxP tutor' },
} as const;

const ACTIVA = (alias: string) => `lower(COALESCE(${alias}.estado_registro, 'activo')) = 'activo'`;

/** Qué cuenta usa cada línea de un asiento de cobros. */
@Injectable()
export class CuentasCobrosService {
  constructor(private readonly auxiliares: CuentasEstudianteService) {}

  /** Para mostrarlas. `null`: falta configurarla, y no se podrá confirmar lo que la use. */
  async mapa(db: Db): Promise<CuentasDeCobro> {
    const [operativas, grupos] = (await Promise.all([
      db.query(
        `SELECT o.codigo AS llave, c.codigo, c.nombre_cuenta AS nombre FROM contabilidad.configuracion_cuenta_operativa o
           JOIN contabilidad.cuenta c USING (id_cuenta) WHERE ${ACTIVA('o')} AND ${ACTIVA('c')}`,
      ),
      db.query(`SELECT g.codigo AS llave, g.codigo, g.nombre FROM contabilidad.grupo_cuenta g WHERE ${ACTIVA('g')}`),
    ])) as Array<Array<Cuenta & { llave: string }>>;
    const buscar = (filas: Array<Cuenta & { llave: string }>, llave: string): Cuenta | null => {
      const fila = filas.find((una) => una.llave === llave);
      return fila ? { codigo: fila.codigo, nombre: fila.nombre } : null;
    };
    return {
      CAJA: buscar(operativas, CONFIGURACION.CAJA),
      BANCO_QR: buscar(operativas, CONFIGURACION.BANCO_QR),
      PAQUETE: buscar(grupos, GRUPO.PAQUETE.codigo),
      SALDO_A_FAVOR: buscar(grupos, GRUPO.SALDO_A_FAVOR.codigo),
      SALDO_EN_DEUDA: buscar(grupos, GRUPO.SALDO_EN_DEUDA.codigo),
      CXC_ALUMNO: buscar(grupos, GRUPO.CXC_ALUMNO.codigo),
      CXC_TUTOR: buscar(grupos, GRUPO.CXC_TUTOR.codigo),
      DESCUENTO: buscar(operativas, CONFIGURACION.DESCUENTO),
      INGRESO: buscar(operativas, CONFIGURACION.INGRESO),
      INGRESO_CURSO: buscar(operativas, CONFIGURACION.INGRESO_CURSO),
      SOBRANTE: buscar(operativas, CONFIGURACION.SOBRANTE),
      RECUPERACION: buscar(operativas, CONFIGURACION.RECUPERACION),
      OTRO_INGRESO: buscar(operativas, CONFIGURACION.OTRO_INGRESO),
      SALDO_ANTERIOR: buscar(operativas, CONFIGURACION.SALDO_ANTERIOR),
    };
  }

  async operativa(manager: EntityManager, concepto: Operativa): Promise<number> {
    const codigo = CONFIGURACION[concepto];
    const [fila] = (await manager.query(
      `SELECT c.id_cuenta FROM contabilidad.configuracion_cuenta_operativa o JOIN contabilidad.cuenta c USING (id_cuenta)
        WHERE o.codigo = $1 AND ${ACTIVA('o')} AND ${ACTIVA('c')}`,
      [codigo],
    )) as Array<{ id_cuenta: string }>;
    if (fila) return Number(fila.id_cuenta);
    throw new ErrorNegocio(
      HttpStatus.UNPROCESSABLE_ENTITY,
      `Falta elegir la cuenta «${codigo}» en Cuentas operativas. Pídeselo al contador.`,
      { code: 'CUENTA_NO_CONFIGURADA', datos: { cuenta: codigo } },
    );
  }

  /** La subcuenta del alumno o del tutor; la crea la primera vez que hace falta. */
  async de(manager: EntityManager, tipo: Subcuenta, titular: string): Promise<number> {
    if (tipo === 'PAQUETE' || tipo === 'CXC_ALUMNO' || tipo === 'SALDO_EN_DEUDA') {
      const entidad = tipo === 'PAQUETE' ? 'ESTUDIANTE_PAQUETE_DIFERIDO' : 'ESTUDIANTE_CXC';
      return this.auxiliares.resolver(manager, Number(titular), entidad, 'la cuenta del alumno');
    }
    const { entidad, columna, etiqueta } = SUBCUENTA[tipo];
    const [existente] = (await manager.query(
      `SELECT a.id_cuenta FROM contabilidad.cuenta_asignacion a JOIN contabilidad.cuenta c USING (id_cuenta)
        WHERE a.entidad_tipo = $1 AND a.${columna} = $2 AND ${ACTIVA('a')} AND ${ACTIVA('c')}
        ORDER BY a.prioridad, a.id_cuenta_asignacion LIMIT 1`,
      [entidad, titular],
    )) as Array<{ id_cuenta: string }>;
    if (existente) return Number(existente.id_cuenta);
    const [{ nombre }] = (await manager.query(
      tipo === 'SALDO_A_FAVOR'
        ? `SELECT CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre FROM persona.persona p WHERE p.id_persona = $1`
        : `SELECT CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre FROM persona.persona_tutor t JOIN persona.persona p USING (id_persona)
            WHERE t.id_tutor = $1`,
      [titular],
    )) as Array<{ nombre: string }>;
    const { codigo, letra } = GRUPO[tipo];
    const id = await this.auxiliares.ensureCuentaByGroupCode(
      manager,
      codigo,
      `${codigo}.${letra}${titular}`,
      `${etiqueta} ${titular} - ${nombre}`,
    );
    await this.auxiliares.ensureCuentaAsignacion(manager, entidad, id, { [columna]: Number(titular) });
    return id;
  }

  async movimientos(manager: EntityManager, lineas: LineaAsiento[]): Promise<AsientoMovimiento[]> {
    const movimientos: AsientoMovimiento[] = [];
    for (const { concepto, titular, debe, haber } of lineas) {
      const id_cuenta = titular
        ? await this.de(manager, concepto as Subcuenta, titular)
        : await this.operativa(manager, concepto as Operativa);
      movimientos.push({ id_cuenta, debe: Number(debe), haber: Number(haber) });
    }
    return movimientos;
  }

  /** Cómo se verá cada línea antes de confirmar: la subcuenta puede no existir todavía. */
  describir(cuentas: CuentasDeCobro, { concepto, titular }: LineaAsiento, nombre: string | null): Cuenta | null {
    const cuenta = cuentas[concepto];
    if (!cuenta || !titular) return cuenta;
    const { letra } = GRUPO[concepto as Subcuenta];
    return { codigo: `${cuenta.codigo}.${letra}${titular}`, nombre: `${cuenta.nombre} · ${nombre ?? titular}` };
  }
}
