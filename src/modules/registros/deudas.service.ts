import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { CuentasDeudaService, tipoDeDeuda } from './cuentas-deuda.service';
import { DineroService, MEDIOS } from './dinero.service';
import { Cuerpo } from './dominio/cuerpo';
import { DeudaPactada, FRECUENCIAS, proximaCuota } from './dominio/cuota';
import { aTexto, bs, centavos, importe, importeObligatorio } from './dominio/importe';
import { activo, Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;
const MOTIVOS = ['PRESTAMO', 'COMPRA_CREDITO', 'SALDO_APERTURA'] as const;
const TIPO = { PRESTAMO: 'PRESTAMO', COMPRA_CREDITO: 'PROVEEDOR' } as const;

/** Lo que el centro debe y las cuotas que va pagando, con su asiento. */
@Injectable()
export class DeudasService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
    private readonly dinero: DineroService,
    private readonly cuentas: CuentasDeudaService,
  ) {}

  async listar() {
    const filas = (await this.dataSource.query(
      `SELECT d.*, p.nombre_proveedor AS acreedor, s.saldo, s.cuotas AS cuotas_pagadas, s.ultimo AS ultimo_pago
         FROM deuda.deuda d JOIN deuda.v_deuda_saldo s USING (id_deuda) JOIN persona.proveedor p ON p.id_proveedor = d.id_proveedor
        WHERE d.estado = 'VIGENTE' ORDER BY d.fecha_inicio DESC, d.id_deuda DESC LIMIT 500`,
    )) as Fila[];
    const data = filas.map((fila) => ({
      id_deuda: String(fila.id_deuda),
      numero: fila.numero,
      motivo: fila.motivo,
      acreedor: fila.acreedor,
      detalle: fila.observaciones,
      fecha_inicio: fila.fecha_inicio,
      monto_inicial: Number(fila.monto_inicial),
      saldo: Number(fila.saldo),
      cuotas_pagadas: fila.cuotas_pagadas,
      ultimo_pago: fila.ultimo_pago,
      proxima_cuota: proximaCuota(pactada(fila)),
    }));
    return { success: true, message: 'Deudas del centro.', data };
  }

  /** Préstamo o compra a crédito generan su asiento; lo que ya está en la apertura, no. */
  async registrar(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('deuda', datos, solicitud, async (tarea, cuerpo) => {
      const { manager } = tarea;
      const motivo = cuerpo.opcionObligatoria('motivo', MOTIVOS, 'Elige de dónde sale la deuda.');
      const id = cuerpo.idObligatorio('id_proveedor', 'Elige a quién se le debe.');
      const [acreedor] = (await manager.query(
        `SELECT nombre_proveedor AS nombre FROM persona.proveedor p WHERE id_proveedor = $1 AND ${activo('p')} FOR NO KEY UPDATE`,
        [id],
      )) as Fila[];
      if (!acreedor)
        throw cuerpo.error(
          'id_proveedor',
          'Esa persona o empresa ya no está disponible.',
          'REFERENCIA_INEXISTENTE',
          UNPROCESSABLE_ENTITY,
        );
      const monto = importeObligatorio(cuerpo, 'monto', 'Escribe cuánto se debe.');
      const enApertura = motivo === 'SALDO_APERTURA';
      const fecha = enApertura
        ? (cuerpo.fechaDeDocumento('fecha_inicio', hoyLaPaz()) ?? hoyLaPaz())
        : await this.dinero.fecha(tarea, cuerpo, 'fecha_inicio');
      const cuentas = await this.cuentas.de(manager, enApertura ? tipoDeDeuda(cuerpo) : TIPO[motivo]);
      if (enApertura) await this.exigirEnApertura(tarea, cuerpo, cuentas, monto);
      if (!cuerpo.si('es_otra')) {
        await this.exigirSinRepetir(tarea, cuerpo, [id, aTexto(monto), fecha]);
        if (motivo === 'COMPRA_CREDITO') await this.exigirQueNoSeaCompra(tarea, cuerpo, id);
      }

      const [fila] = (await manager.query(
        `INSERT INTO deuda.deuda
           (id_proveedor, monto_inicial, tasa_anual, tipo_tasa, plazo_meses, tipo_calculo_cuotas, frecuencia_cuotas,
            anualidad_acordada, seguro_desgravamen_fijo, fecha_inicio, observaciones)
         VALUES ($1, $2, $3, 'SIMPLE', $4, $5, $6, $7, $8, $9, $10) RETURNING id_deuda`,
        [
          id,
          aTexto(monto),
          this.tasa(cuerpo),
          cuerpo.entero('plazo_meses', 1, 600) ?? cuerpo.falta('plazo_meses', 'Escribe en cuántos meses se paga.'),
          cuerpo.opcion('tipo_calculo_cuotas', ['FRANCES', 'ALEMAN', 'AMERICANO']) ?? 'FRANCES',
          cuerpo.opcion('frecuencia_cuotas', FRECUENCIAS) ?? 'MENSUAL',
          cuerpo.decimal('cuota_acordada', { positivo: true }),
          cuerpo.decimal('seguro'),
          fecha,
          cuerpo.texto('detalle', 1000),
        ],
      )) as Fila[];
      const numero = await this.dinero.numero(manager, 'DE', fecha);
      const asiento = enApertura
        ? null
        : await this.dinero.contabilizar(tarea, {
            tipo: 'DEUDA',
            subTipo: 'ALTA_DEUDA',
            fecha,
            glosa: `Deuda ${numero} con ${String(acreedor.nombre)}`,
            lineas: [
              { cuenta: await this.contrapartida(tarea, cuerpo, motivo), debe: monto },
              { cuenta: cuentas.pasivo, haber: monto },
            ],
            referencias: { id_deuda: fila.id_deuda, id_proveedor: id },
          });
      await manager.query(
        `UPDATE deuda.deuda SET numero = $2, motivo = $3, id_cuenta_pasivo = $4, id_cuenta_amortizacion = $5, id_transaccion = $6
          WHERE id_deuda = $1`,
        [fila.id_deuda, numero, motivo, cuentas.pasivo, cuentas.amortizacion, asiento],
      );
      return {
        id_deuda: String(fila.id_deuda),
        numero,
        id_transaccion: asiento,
        acreedor: acreedor.nombre,
        monto: monto / 100,
      };
    });
    return { success: true, message: `La deuda con ${data.acreedor} quedó registrada.`, data };
  }

  async pagarCuota(idDeuda: string, datos: unknown, solicitud: SolicitudIdempotente) {
    // La deuda va en la dirección: la misma clave no puede servir para pagar otra.
    const contenido = { ...(datos as Fila), id_deuda: idDeuda };
    const data = await this.registro.ejecutar('deuda-cuota', contenido, solicitud, async (tarea, cuerpo) => {
      const { manager } = tarea;
      const id = cuerpo.idObligatorio('id_deuda', 'Elige la deuda.');
      const partes = {
        capital: importe(cuerpo, 'capital'),
        interes: importe(cuerpo, 'interes'),
        seguro: importe(cuerpo, 'seguro'),
        otros: importe(cuerpo, 'otros'),
      };
      const total = partes.capital + partes.interes + partes.seguro + partes.otros;
      if (!total) cuerpo.falta('capital', 'Escribe cuánto se pagó.');
      const fecha = await this.dinero.fecha(tarea, cuerpo, 'fecha_pago');
      const [deuda] = (await manager.query(
        `SELECT d.*, p.nombre_proveedor AS acreedor FROM deuda.deuda d JOIN persona.proveedor p USING (id_proveedor)
          WHERE d.id_deuda = $1 FOR NO KEY UPDATE OF d`,
        [id],
      )) as Fila[];
      if (!deuda) throw cuerpo.error('id_deuda', 'La deuda elegida no existe.', 'NO_ENCONTRADO', HttpStatus.NOT_FOUND);
      this.exigirPagable(cuerpo, deuda, fecha);
      // Con la deuda ya bloqueada: otra cuota simultánea espera y encuentra este saldo.
      const [{ saldo, cuotas }] = (await manager.query(
        `SELECT saldo, cuotas FROM deuda.v_deuda_saldo WHERE id_deuda = $1`,
        [id],
      )) as Fila[];
      const vistas = cuerpo.entero('cuotas_vistas', 0, 100_000);
      if (vistas !== null && vistas !== Number(cuotas))
        throw cuerpo.error(
          'id_deuda',
          'Mientras llenabas esto, cambiaron las cuotas de esta deuda. Mira cuánto se debe ahora y revisa si es la misma.',
          'DEUDA_CAMBIO',
          CONFLICT,
        );
      const debido = centavos(saldo);
      if (partes.capital > debido) {
        throw cuerpo.error(
          'capital',
          `Solo se debe ${aTexto(debido)}. Revisa cuánto de la cuota baja la deuda.`,
          'MAYOR_AL_SALDO',
          CONFLICT,
        );
      }
      const { medio, salida } = await this.dinero.medio(tarea, cuerpo, total, fecha);
      const numero = await this.dinero.numero(manager, 'CU', fecha);
      const asiento = await this.dinero.contabilizar(tarea, {
        tipo: 'DEUDA',
        subTipo: 'CUOTA_DEUDA',
        fecha,
        glosa: `Cuota ${numero} de la deuda ${String(deuda.numero ?? id)} con ${String(deuda.acreedor)}`,
        lineas: [
          ...(await this.cuentas.lineasDeCuota(manager, Number(deuda.id_cuenta_amortizacion), {
            capital: partes.capital,
            interes: partes.interes,
            cargos: partes.seguro + partes.otros,
          })),
          ...(await this.dinero.lineasDeSalida(manager, salida)),
        ],
        referencias: { id_deuda: id, id_proveedor: deuda.id_proveedor },
        salida,
      });
      const [pago] = (await manager.query(
        `INSERT INTO deuda.pago (id_deuda, fecha_pago, capital_amortizado, interes_pagado, seguro_desgravamen_pagado,
           otros_recargos_pagados, observaciones, numero, medio, id_transaccion)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id_pago`,
        [
          id,
          fecha,
          ...[partes.capital, partes.interes, partes.seguro, partes.otros].map(aTexto),
          cuerpo.texto('detalle', 1000),
          numero,
          medio,
          asiento,
        ],
      )) as Fila[];
      return {
        id_pago: String(pago.id_pago),
        numero,
        id_transaccion: asiento,
        acreedor: deuda.acreedor,
        total: total / 100,
        saldo: (debido - partes.capital) / 100,
        caja_cerrada: await this.dinero.cajaCerrada(manager, asiento),
      };
    });
    return { success: true, message: `Cuota registrada. Queda por pagar ${bs(Math.round(data.saldo * 100))}.`, data };
  }

  /** Lo que entró a cambio: el dinero del préstamo, o el gasto o equipo que se compró a crédito. */
  private async contrapartida(tarea: Tarea, cuerpo: Cuerpo, motivo: 'PRESTAMO' | 'COMPRA_CREDITO'): Promise<number> {
    if (motivo === 'COMPRA_CREDITO')
      return (await this.dinero.clasificacion(tarea, cuerpo, ['GASTO', 'ACTIVO'])).cuenta;
    const medio = cuerpo.opcionObligatoria('medio', MEDIOS, 'Elige dónde entró el dinero.');
    return this.dinero.cuenta(tarea.manager, medio === 'BANCO' ? 'CANAL_PAGO_TRANSFERENCIA' : 'CANAL_COBRO_EFECTIVO');
  }

  /** La apertura tiene un total por cuenta, sin nombres: entre todas no se puede detallar más que eso. */
  private async exigirEnApertura(
    { manager }: Tarea,
    cuerpo: Cuerpo,
    { pasivo, amortizacion }: { pasivo: number; amortizacion: number },
    monto: number,
  ): Promise<void> {
    await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended('cpa.deudas.apertura', 0))`);
    const [{ apertura, detallado }] = (await manager.query(
      `SELECT (SELECT COALESCE(sum(haber - debe), 0) FROM contabilidad.v_apertura_vigente WHERE id_cuenta IN ($1, $2)) AS apertura,
              (SELECT COALESCE(sum(monto_inicial), 0) FROM deuda.deuda
                WHERE motivo = 'SALDO_APERTURA' AND estado = 'VIGENTE' AND id_cuenta_pasivo = $1) AS detallado`,
      [pasivo, amortizacion],
    )) as Fila[];
    const queda = centavos(apertura) - centavos(detallado);
    if (monto <= queda) return;
    throw cuerpo.error(
      'monto',
      queda > 0
        ? `El balance de apertura solo tiene ${bs(queda)} de estas deudas sin detallar.`
        : 'El balance de apertura no tiene más deudas de este tipo por detallar.',
      'NO_ESTA_EN_APERTURA',
      UNPROCESSABLE_ENTITY,
    );
  }

  /** El proveedor ya está bloqueado: la segunda persona espera y encuentra la primera deuda. */
  private async exigirSinRepetir({ manager }: Tarea, cuerpo: Cuerpo, deuda: unknown[]): Promise<void> {
    const iguales = (await manager.query(
      `SELECT 1 FROM deuda.deuda
        WHERE id_proveedor = $1 AND monto_inicial = $2 AND fecha_inicio = $3 AND estado <> 'ANULADO' LIMIT 1`,
      deuda,
    )) as unknown[];
    if (!iguales.length) return;
    throw cuerpo.error(
      'es_otra',
      'Ya está registrada una deuda igual: la misma persona o empresa, el mismo monto y el mismo día. Confirma solo si es otra.',
      'YA_EXISTE',
      CONFLICT,
    );
  }

  /** Una compra registrada como «por pagar» ya es una deuda: anotarla aquí la duplicaría. */
  private async exigirQueNoSeaCompra({ manager }: Tarea, cuerpo: Cuerpo, idProveedor: string): Promise<void> {
    const [{ saldo }] = (await manager.query(
      'SELECT COALESCE(sum(saldo), 0) AS saldo FROM contabilidad.v_compra_saldo WHERE id_proveedor = $1',
      [idProveedor],
    )) as Fila[];
    if (!centavos(saldo)) return;
    throw cuerpo.error(
      'es_otra',
      `Ya se le deben ${bs(centavos(saldo))} por compras registradas. Si es la misma deuda, no la repitas.`,
      'POSIBLE_DUPLICADO',
      CONFLICT,
    );
  }

  private exigirPagable(cuerpo: Cuerpo, deuda: Fila, fecha: string): void {
    if (deuda.estado === 'ANULADO')
      throw cuerpo.error('id_deuda', 'Esa deuda está anulada: no recibe cuotas.', 'DEUDA_ANULADA', CONFLICT);
    if (!deuda.motivo)
      throw cuerpo.error(
        'id_deuda',
        'Esta deuda es anterior y no está en contabilidad. El contador debe revisarla primero en «Registros sin asiento».',
        'DEUDA_SIN_CLASIFICAR',
        CONFLICT,
      );
    if (deuda.motivo !== 'SALDO_APERTURA' && fecha < String(deuda.fecha_inicio))
      throw cuerpo.error(
        'fecha_pago',
        'La cuota es anterior a la deuda. Revisa la fecha.',
        'FECHA_INVALIDA',
        UNPROCESSABLE_ENTITY,
      );
  }

  private tasa(cuerpo: Cuerpo): string {
    const tasa = cuerpo.decimal('tasa_anual', { decimales: 4 }) ?? '0';
    if (Number(tasa) < 100) return tasa;
    throw cuerpo.error(
      'tasa_anual',
      'Escribe el porcentaje al año: 12 para 12 %.',
      'DATO_INVALIDO',
      HttpStatus.BAD_REQUEST,
    );
  }
}

const numero = (valor: unknown) => (valor === null || valor === undefined ? null : Number(valor));

const pactada = (fila: Fila): DeudaPactada => ({
  ...(fila as unknown as DeudaPactada),
  monto_inicial: Number(fila.monto_inicial),
  saldo: Number(fila.saldo),
  tasa_anual: Number(fila.tasa_anual),
  plazo_meses: Number(fila.plazo_meses),
  anualidad_acordada: numero(fila.anualidad_acordada),
  seguro_desgravamen_fijo: numero(fila.seguro_desgravamen_fijo),
  seguro_desgravamen_variable: numero(fila.seguro_desgravamen_variable),
});
