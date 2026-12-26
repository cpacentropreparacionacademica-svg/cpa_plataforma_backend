import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { Cuerpo } from './dominio/cuerpo';
import { DeudaPactada, FRECUENCIAS, proximaCuota } from './dominio/cuota';
import { activo, Fila, RegistroService } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;
const PAGADO = `(SELECT COALESCE(sum(capital_amortizado), 0) FROM deuda.pago WHERE id_deuda = d.id_deuda)`;

/** Lo que el centro debe y las cuotas que va pagando. No escribe asientos: eso sigue en contabilidad. */
@Injectable()
export class DeudasService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
  ) {}

  async listar() {
    const filas = (await this.dataSource.query(
      `SELECT d.*, p.nombre_proveedor AS acreedor, d.monto_inicial - ${PAGADO} AS saldo,
              (SELECT count(*)::int FROM deuda.pago WHERE id_deuda = d.id_deuda) AS cuotas_pagadas,
              (SELECT max(fecha_pago) FROM deuda.pago WHERE id_deuda = d.id_deuda) AS ultimo_pago
         FROM deuda.deuda d JOIN persona.proveedor p USING (id_proveedor)
        ORDER BY d.fecha_inicio DESC, d.id_deuda DESC LIMIT 500`,
    )) as Fila[];
    const data = filas.map((fila) => ({
      id_deuda: String(fila.id_deuda),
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

  async registrar(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('deuda', datos, solicitud, async (tarea, cuerpo) => {
      const { manager } = tarea;
      const proveedor = cuerpo.idObligatorio('id_proveedor', 'Elige a quién se le debe.');
      const [acreedor] = (await manager.query(
        `SELECT nombre_proveedor FROM persona.proveedor p WHERE id_proveedor = $1 AND ${activo('p')}`,
        [proveedor],
      )) as Fila[];
      if (!acreedor)
        throw cuerpo.error(
          'id_proveedor',
          'Esa persona o empresa ya no está disponible.',
          'REFERENCIA_INEXISTENTE',
          UNPROCESSABLE_ENTITY,
        );
      const monto = cuerpo.decimalObligatorio('monto', 'Escribe cuánto se debe.', { positivo: true });
      const inicio = cuerpo.fechaDeDocumento('fecha_inicio') ?? hoyLaPaz();
      await this.registro.deAUno(tarea, `deuda ${proveedor}`);
      if (!cuerpo.si('es_otra')) await this.exigirSinRepetir(manager, cuerpo, [proveedor, monto, inicio]);
      const [fila] = (await manager.query(
        `INSERT INTO deuda.deuda
           (id_proveedor, monto_inicial, tasa_anual, tipo_tasa, plazo_meses, tipo_calculo_cuotas, frecuencia_cuotas,
            anualidad_acordada, seguro_desgravamen_fijo, fecha_inicio, observaciones)
         VALUES ($1, $2, $3, 'SIMPLE', $4, $5, $6, $7, $8, $9, $10) RETURNING id_deuda, monto_inicial`,
        [
          proveedor,
          monto,
          this.tasa(cuerpo),
          cuerpo.entero('plazo_meses', 1, 600) ?? cuerpo.falta('plazo_meses', 'Escribe en cuántos meses se paga.'),
          cuerpo.opcion('tipo_calculo_cuotas', ['FRANCES', 'ALEMAN', 'AMERICANO']) ?? 'FRANCES',
          cuerpo.opcion('frecuencia_cuotas', FRECUENCIAS) ?? 'MENSUAL',
          cuerpo.decimal('cuota_acordada', { positivo: true }),
          cuerpo.decimal('seguro'),
          inicio,
          cuerpo.texto('detalle', 1000),
        ],
      )) as Fila[];
      return {
        id_deuda: String(fila.id_deuda),
        acreedor: acreedor.nombre_proveedor,
        monto: Number(fila.monto_inicial),
      };
    });
    return { success: true, message: `La deuda con ${data.acreedor} quedó registrada.`, data };
  }

  async pagarCuota(idDeuda: string, datos: unknown, solicitud: SolicitudIdempotente) {
    // La deuda va en la dirección: la misma clave no puede servir para pagar otra.
    const contenido = { ...(datos as Fila), id_deuda: idDeuda };
    const data = await this.registro.ejecutar('deuda-cuota', contenido, solicitud, async ({ manager }, cuerpo) => {
      const id = cuerpo.idObligatorio('id_deuda', 'Elige la deuda.');
      const partes = {
        capital: cuerpo.decimal('capital') ?? '0',
        interes: cuerpo.decimal('interes') ?? '0',
        seguro: cuerpo.decimal('seguro') ?? '0',
        otros: cuerpo.decimal('otros') ?? '0',
      };
      if (Object.values(partes).every((parte) => Number(parte) === 0))
        cuerpo.falta('capital', 'Escribe cuánto se pagó.');
      const fecha = cuerpo.fechaDeDocumento('fecha_pago', hoyLaPaz()) ?? hoyLaPaz();
      const [deuda] = (await manager.query(
        `SELECT p.nombre_proveedor AS acreedor, d.fecha_inicio FROM deuda.deuda d JOIN persona.proveedor p USING (id_proveedor)
          WHERE d.id_deuda = $1 FOR UPDATE OF d`,
        [id],
      )) as Fila[];
      if (!deuda) throw cuerpo.error('id_deuda', 'La deuda elegida no existe.', 'NO_ENCONTRADO', HttpStatus.NOT_FOUND);
      if (fecha < String(deuda.fecha_inicio))
        throw cuerpo.error(
          'fecha_pago',
          'Es de antes de la deuda. Revisa la fecha.',
          'FECHA_INVALIDA',
          UNPROCESSABLE_ENTITY,
        );
      // Con la deuda ya bloqueada: otra cuota simultánea espera y encuentra este saldo.
      const [{ saldo, alcanza, pagadas }] = (await manager.query(
        `SELECT s.saldo, $2::numeric <= s.saldo AS alcanza,
                (SELECT count(*)::int FROM deuda.pago WHERE id_deuda = $1) AS pagadas
           FROM (SELECT d.monto_inicial - ${PAGADO} AS saldo FROM deuda.deuda d WHERE d.id_deuda = $1) s`,
        [id, partes.capital],
      )) as Fila[];
      const vistas = cuerpo.entero('cuotas_vistas', 0, 100_000);
      if (vistas !== null && vistas !== Number(pagadas)) {
        throw cuerpo.error(
          'id_deuda',
          `Mientras llenabas esto, otra persona registró una cuota de esta deuda. Mira cuánto se debe ahora y revisa si es la misma.`,
          'DEUDA_CAMBIO',
          CONFLICT,
        );
      }
      if (!alcanza) {
        throw cuerpo.error(
          'capital',
          `Solo se debe ${Number(saldo).toFixed(2)}. Revisa cuánto de la cuota baja la deuda.`,
          'MAYOR_AL_SALDO',
          CONFLICT,
        );
      }
      const [pago] = (await manager.query(
        `INSERT INTO deuda.pago
           (id_deuda, fecha_pago, capital_amortizado, interes_pagado, seguro_desgravamen_pagado, otros_recargos_pagados, observaciones)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id_pago, capital_amortizado + interes_pagado + seguro_desgravamen_pagado + otros_recargos_pagados AS total,
                   $8::numeric - capital_amortizado AS saldo`,
        [id, fecha, partes.capital, partes.interes, partes.seguro, partes.otros, cuerpo.texto('detalle', 1000), saldo],
      )) as Fila[];
      return {
        id_pago: String(pago.id_pago),
        acreedor: deuda.acreedor,
        total: Number(pago.total),
        saldo: Number(pago.saldo),
      };
    });
    return {
      success: true,
      message: `Cuota registrada. Queda por pagar Bs ${data.saldo.toFixed(2).replace('.', ',')}.`,
      data,
    };
  }

  private async exigirSinRepetir(manager: EntityManager, cuerpo: Cuerpo, deuda: unknown[]): Promise<void> {
    const iguales = (await manager.query(
      `SELECT 1 FROM deuda.deuda WHERE id_proveedor = $1 AND monto_inicial = $2 AND fecha_inicio = $3 LIMIT 1`,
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
