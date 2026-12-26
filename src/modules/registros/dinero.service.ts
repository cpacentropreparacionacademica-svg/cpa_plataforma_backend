import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { AsientoMovimiento, resolveCuentaOperativaId } from '../../common/utils/accounting.util';
import { exigirFecha, hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { AsientoService } from '../contabilidad/asiento/asiento.service';
import { Cuerpo } from './dominio/cuerpo';
import { Fila, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

/** Cuentas que el contador cambia en «Cuentas operativas», con la del plan actual por si faltaran. */
const CUENTAS = {
  CANAL_COBRO_EFECTIVO: ['1.1.01.001', 'la cuenta de efectivo'],
  CANAL_PAGO_TRANSFERENCIA: ['1.1.01.003', 'la cuenta del banco'],
  EXISTENCIAS_PRODUCTO_TIENDA: ['1.1.08.001', 'la cuenta de existencias'],
  PASIVO_PROVEEDORES: ['2.1.02.001', 'la cuenta de proveedores'],
  PASIVO_PRESTAMOS: ['2.2.01.001', 'la cuenta de préstamos'],
  PASIVO_PRESTAMOS_AMORTIZACION: ['2.2.01.002', 'la cuenta de capital pagado'],
  GASTO_INTERESES_DEUDA: ['5.5.001', 'la cuenta de intereses'],
  GASTO_CARGOS_DEUDA: ['5.6.002', 'la cuenta de cargos de las deudas'],
  GASTO_DIFERENCIA_EXISTENCIAS: ['5.6.002', 'la cuenta de faltantes'],
  INGRESO_DIFERENCIA_EXISTENCIAS: ['4.2.02.001', 'la cuenta de sobrantes'],
} as const;
export type CuentaOperativa = keyof typeof CUENTAS;

export const MEDIOS = ['EFECTIVO', 'BANCO'] as const;
export type Medio = (typeof MEDIOS)[number];
interface Caja {
  cajero: string;
  tienda: string;
}
/** De dónde sale el dinero de un documento, en centavos. */
export interface Salida {
  efectivo: number;
  banco: number;
  caja: Caja | null;
}
export interface Linea {
  cuenta: number;
  /** Centavos. */
  debe?: number;
  haber?: number;
}
interface Asiento {
  tipo: 'BIEN' | 'DEUDA' | 'GENERAL';
  subTipo: string;
  fecha: string;
  glosa: string;
  lineas: Linea[];
  referencias?: Fila;
  salida?: Salida;
}

/** Lo común a todo lo que mueve dinero o deuda: sus cuentas, su número, su asiento y su caja. */
@Injectable()
export class DineroService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly asientos: AsientoService,
  ) {}

  /** Tipos de gasto y de equipo, y las cajas de tienda que tuvieron movimiento ese día. */
  async opciones(fecha: unknown) {
    const dia = fecha ? exigirFecha(fecha, 'fecha') : hoyLaPaz();
    const [tipos, cajas] = (await Promise.all([
      this.dataSource.query(
        `SELECT codigo, nombre, codigo LIKE 'ACTIVO\\_%' AS equipo FROM contabilidad.configuracion_cuenta_operativa
          WHERE (codigo LIKE 'GASTO\\_COMPRA\\_%' OR codigo LIKE 'ACTIVO\\_COMPRA\\_%')
            AND lower(COALESCE(estado_registro, 'activo')) = 'activo'
          ORDER BY codigo LIKE '%\\_VARIOS', nombre`,
      ),
      this.dataSource.query(
        `SELECT m.cajero::text AS id_cajero, NULLIF(CONCAT_WS(' ', p.nombres, p.apellidos), '') AS cajero,
                m.id_tienda::text AS id_tienda, t.nombre AS tienda, bool_or(m.id_cierre IS NOT NULL) AS cerrada
           FROM contabilidad.v_movimiento_caja m
           JOIN persona.persona p ON p.id_persona = m.cajero JOIN infraestructura.tienda t ON t.id_tienda = m.id_tienda
          WHERE m.fecha = $1::date GROUP BY 1, 2, 3, 4 ORDER BY 4, 2`,
        [dia],
      ),
    ])) as [Fila[], Fila[]];
    const sinTipo = ({ codigo, nombre }: Fila) => ({ codigo, nombre });
    return {
      success: true,
      message: 'Opciones.',
      data: {
        gastos: tipos.filter(({ equipo }) => !equipo).map(sinTipo),
        equipos: tipos.filter(({ equipo }) => equipo).map(sinTipo),
        cajas,
      },
    };
  }

  cuenta(manager: EntityManager, codigo: CuentaOperativa): Promise<number> {
    const [porDefecto, nombre] = CUENTAS[codigo];
    return resolveCuentaOperativaId(manager, codigo, porDefecto, nombre);
  }

  /** La cuenta del tipo de gasto o de equipo elegido. */
  async clasificacion({ manager }: Tarea, cuerpo: Cuerpo, tipos: ReadonlyArray<'GASTO' | 'ACTIVO'>) {
    const codigo = cuerpo.textoObligatorio('clasificacion', 80, 'Elige de qué tipo es.');
    const [fila] = (await manager.query(
      `SELECT o.codigo, o.id_cuenta FROM contabilidad.configuracion_cuenta_operativa o JOIN contabilidad.cuenta c USING (id_cuenta)
        WHERE o.codigo = $1 AND split_part(o.codigo, '_', 1) = ANY ($2::text[]) AND split_part(o.codigo, '_', 2) = 'COMPRA'
          AND lower(COALESCE(o.estado_registro, 'activo')) = 'activo' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'`,
      [codigo, tipos],
    )) as Fila[];
    if (fila) return { codigo, cuenta: Number(fila.id_cuenta) };
    throw cuerpo.error(
      'clasificacion',
      'Ese tipo ya no está disponible. Elige otro.',
      'OPCION_NO_VALIDA',
      UNPROCESSABLE_ENTITY,
    );
  }

  /** Un día que ya llegó y que no cubre el balance de apertura: lo anterior ya está en él. */
  async fecha({ manager }: Tarea, cuerpo: Cuerpo, campo: string): Promise<string> {
    const fecha = cuerpo.fecha(campo) ?? hoyLaPaz();
    if (fecha > hoyLaPaz())
      throw cuerpo.error(campo, 'No puede ser de un día que no llegó.', 'FECHA_INVALIDA', UNPROCESSABLE_ENTITY);
    const [{ apertura }] = (await manager.query(
      'SELECT max(fecha)::text AS apertura FROM contabilidad.v_apertura_vigente',
    )) as Array<{ apertura: string | null }>;
    if (apertura && fecha <= apertura)
      throw cuerpo.error(
        campo,
        `Lo que pasó hasta el ${apertura.split('-').reverse().join('/')} ya está en el balance de apertura: no se registra otra vez.`,
        'ANTES_DE_APERTURA',
        UNPROCESSABLE_ENTITY,
      );
    return fecha;
  }

  /** Con qué se pagó todo un documento, y de qué caja si fue en efectivo. */
  async medio(tarea: Tarea, cuerpo: Cuerpo, total: number, fecha: string): Promise<{ medio: Medio; salida: Salida }> {
    const medio = cuerpo.opcionObligatoria('medio', MEDIOS, 'Elige cómo se pagó.');
    const [efectivo, banco] = medio === 'EFECTIVO' ? [total, 0] : [0, total];
    return { medio, salida: { efectivo, banco, caja: await this.caja(tarea, cuerpo, efectivo, fecha) } };
  }

  /** La caja de tienda de donde salió el efectivo. Sin indicarla, fue otro efectivo del centro. */
  async caja({ manager }: Tarea, cuerpo: Cuerpo, efectivo: number, fecha: string): Promise<Caja | null> {
    const elegida = cuerpo.parte('caja');
    if (!elegida) return null;
    if (efectivo === 0)
      throw cuerpo.error('caja', 'Solo el efectivo sale de una caja.', 'REGLA_NO_CUMPLIDA', UNPROCESSABLE_ENTITY);
    const caja = {
      cajero: elegida.idObligatorio('id_cajero', 'Elige la caja.'),
      tienda: elegida.idObligatorio('id_tienda', 'Elige la caja.'),
    };
    const abiertas = (await manager.query(
      `SELECT 1 FROM contabilidad.v_movimiento_caja WHERE cajero = $1 AND id_tienda = $2 AND fecha = $3::date LIMIT 1`,
      [caja.cajero, caja.tienda, fecha],
    )) as unknown[];
    if (abiertas.length) return caja;
    throw cuerpo.error(
      'caja',
      'Esa caja no tuvo movimiento ese día. Elige otra, u «Otro efectivo».',
      'CAJA_SIN_MOVIMIENTOS',
      UNPROCESSABLE_ENTITY,
    );
  }

  /** Las líneas que sacan el dinero. */
  async lineasDeSalida(manager: EntityManager, { efectivo, banco }: Salida): Promise<Linea[]> {
    return [
      { cuenta: await this.cuenta(manager, 'CANAL_COBRO_EFECTIVO'), haber: efectivo },
      { cuenta: await this.cuenta(manager, 'CANAL_PAGO_TRANSFERENCIA'), haber: banco },
    ];
  }

  async numero(manager: EntityManager, serie: string, fecha: string): Promise<string> {
    const [{ numero }] = (await manager.query('SELECT infraestructura.fn_siguiente_numero($1, $2::date) AS numero', [
      serie,
      fecha,
    ])) as Array<{ numero: string }>;
    return numero;
  }

  /** Sin importe no hay asiento, pero un mes cerrado tampoco admite el documento. */
  async exigirMesAbierto(manager: EntityManager, fecha: string): Promise<void> {
    await manager.query('SELECT contabilidad.fn_exigir_periodo_abierto($1::date)', [fecha]);
  }

  async contabilizar({ manager, actor }: Tarea, asiento: Asiento): Promise<string> {
    const { transaccion } = await this.asientos.crear(
      manager,
      {
        ...asiento.referencias,
        tipo_transaccion: asiento.tipo,
        sub_tipo_transaccion: asiento.subTipo,
        fecha_transaccion: asiento.fecha,
        glosa: asiento.glosa.slice(0, 300),
      },
      movimientos(asiento.lineas),
      actor,
    );
    const id = String(transaccion.id_transaccion);
    const { caja, efectivo = 0 } = asiento.salida ?? {};
    // Al final: toma el turno de la caja, y quien la cierra espera a que esto termine.
    if (caja)
      await manager.query(
        `INSERT INTO contabilidad.caja_salida (id_transaccion, id_cajero, id_tienda, importe) VALUES ($1, $2, $3, $4)`,
        [id, caja.cajero, caja.tienda, efectivo / 100],
      );
    return id;
  }

  /** ¿La caja ya se había cerrado? Entonces lo pagado aparece allí como posterior al cierre. */
  async cajaCerrada(manager: EntityManager, idTransaccion: string | null): Promise<boolean> {
    const [fila] = (await manager.query(`SELECT 1 FROM contabilidad.v_movimiento_caja WHERE id = $1 AND posterior`, [
      idTransaccion,
    ])) as unknown[];
    return Boolean(fila);
  }
}

/** Una línea por cuenta y lado, sin las que quedaron en cero. */
export function movimientos(lineas: Linea[]): AsientoMovimiento[] {
  const suma = new Map<string, Required<Linea>>();
  for (const { cuenta, debe = 0, haber = 0 } of lineas) {
    if (debe === 0 && haber === 0) continue;
    const clave = `${cuenta}/${debe > 0}`;
    const previa = suma.get(clave) ?? { cuenta, debe: 0, haber: 0 };
    suma.set(clave, { cuenta, debe: previa.debe + debe, haber: previa.haber + haber });
  }
  return [...suma.values()].map(({ cuenta, debe, haber }) => ({
    id_cuenta: cuenta,
    debe: debe / 100,
    haber: haber / 100,
  }));
}
