import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import {
  bloquearAlumnos,
  bloquearTutor,
  conflicto,
  exigirClave,
  exigirId,
  exigirNoSerAlumno,
  falta,
  fechaDeDocumento,
  numerarAsientos,
  regla,
  separacion,
  siguienteNumero,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import { exigirQuedaAFavor, referenciaDeQr } from '../dominio/cuadre';
import { exigirSinRepetir } from '../posible-repetido';
import { asignarQr } from '../pagos-qr/reparto-qr';
import { comprobantes, exigirEnBanco } from '../por-revisar/en-banco';
import type { CobrarDto } from './deudas.dto';
import { DeudasLectura, Partida } from './deudas.lectura';
import { conPartidas, elegirSaldoAFavor, exigirSaldoAFavor, juntarSaldos } from './saldo-a-favor';

/** De quién es la deuda que se cobra. */
type Deudor = { tipo: 'ALUMNO' | 'TUTOR'; id: string };

/** Recibos: un alumno paga lo que debe, o un tutor entrega el efectivo que faltaba. */
@Injectable()
export class CobrosService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asientos: AsientoService,
    private readonly cuentas: CuentasCobrosService,
    private readonly lectura: DeudasLectura,
  ) {}

  cobrar(idPersona: string, deudor: Deudor, cuerpo: CobrarDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    exigirId(deudor.id, 'No se encontró a quien debe.');
    if (deudor.tipo === 'ALUMNO') exigirNoSerAlumno(idPersona, [deudor.id]);
    return this.idempotencia.ejecutar('deuda.cobrar', solicitud, { deudor, ...cuerpo }, async (manager) => {
      const esAlumno = deudor.tipo === 'ALUMNO';
      const [efectivo, qr] = [cuerpo.efectivo, cuerpo.qr].map(aCentavos);
      const aFavor = aCentavos(cuerpo.saldo_a_favor);
      const queda = aCentavos(cuerpo.queda_a_favor);
      const total = efectivo + qr + aFavor;
      if (total === 0) throw falta('efectivo', 'Indica cuánto paga en efectivo, por QR o con su saldo a favor.');
      if (aFavor + queda && !esAlumno) {
        const campo = aFavor ? 'saldo_a_favor' : 'queda_a_favor';
        throw regla('REGLA_NO_CUMPLIDA', campo, 'El saldo a favor es de los alumnos.');
      }
      const referencia = referenciaDeQr(cuerpo.referencia_qr, qr);
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);

      if (esAlumno) await bloquearAlumnos(manager, [deudor.id]);
      else {
        await bloquearTutor(manager, deudor.id);
        await this.exigirOtraPersona(manager, idPersona, deudor.id);
      }
      await exigirSinRepetir(manager, 'RECIBO', cuerpo.es_otra, [
        ...[esAlumno ? deudor.id : null, esAlumno ? null : deudor.id, fecha, aImporte(efectivo), aImporte(qr)],
        ...[aImporte(aFavor), referencia],
      ]);
      // Sin lo que ya se cobró en caja y espera el check: eso no se paga dos veces.
      const pendientes = (
        await this.lectura.partidas(manager, esAlumno ? 'ESTUDIANTE_CXC' : 'TUTOR_CXC', deudor.id)
      ).filter(({ saldo }) => !saldo.startsWith('-') && aCentavos(saldo) > 0);
      const elegidas = this.repartir(cuerpo, pendientes, { total, queda, aFavor });
      const reciente = pendientes
        .flatMap(({ id, fecha_contable }) => (elegidas[id] ? fecha_contable : []))
        .sort()
        .at(-1);
      if (reciente && fecha < reciente) {
        throw regla('FECHA_INVALIDA', 'fecha', `El pago no puede ser anterior a la deuda (${reciente}).`);
      }

      if (esAlumno) await exigirSaldoAFavor(manager, { idEstudiante: deudor.id, fecha }, aFavor);

      const numero = await siguienteNumero(manager, 'RC', fecha);
      await asignarQr(manager, numero, idPersona, [
        { referencia: referencia ?? '', importe: qr, total: cuerpo.qr_total },
      ]);
      // Este recibo va directo a los libros: no hay a quién observarlo después.
      const pago = { fecha, referencias: comprobantes([{ qr: aImporte(qr), referencia_qr: referencia }]) };
      await exigirEnBanco(manager, numero, pago, 'Revisa el comprobante antes de registrarlo.');
      const movimientos: Array<{ id_cuenta: number; debe: number; haber: number }> = [];
      if (efectivo) {
        movimientos.push({ id_cuenta: await this.cuentas.operativa(manager, 'CAJA'), debe: efectivo / 100, haber: 0 });
      }
      if (qr) {
        movimientos.push({ id_cuenta: await this.cuentas.operativa(manager, 'BANCO_QR'), debe: qr / 100, haber: 0 });
      }
      const cuenta = await this.cuentas.de(manager, esAlumno ? 'CXC_ALUMNO' : 'CXC_TUTOR', deudor.id);
      const saldo = await elegirSaldoAFavor(manager, deudor.id, fecha, aFavor);
      const pasivo = aFavor - saldo.enDeuda;
      const cuentaAFavor = pasivo + queda ? await this.cuentas.de(manager, 'SALDO_A_FAVOR', deudor.id) : 0;
      if (pasivo) movimientos.push({ id_cuenta: cuentaAFavor, debe: pasivo / 100, haber: 0 });
      if (saldo.enDeuda) movimientos.push({ id_cuenta: cuenta, debe: saldo.enDeuda / 100, haber: 0 });
      movimientos.push({ id_cuenta: cuenta, debe: 0, haber: (total - queda) / 100 });
      if (queda) movimientos.push({ id_cuenta: cuentaAFavor, debe: 0, haber: queda / 100 });
      const partidas = juntarSaldos([saldo, { cobradas: elegidas, aFavor: {}, enDeuda: 0 }]);
      const { transaccion } = await conPartidas(manager, partidas, () =>
        this.asientos.crear(
          manager,
          {
            tipo_transaccion: 'GENERAL',
            sub_tipo_transaccion: esAlumno ? 'COBRO_DEUDA_ALUMNO' : 'ENTREGA_EFECTIVO_TUTOR',
            fecha_transaccion: fecha,
            glosa: `${numero} · ${esAlumno ? 'Cobro de deuda' : 'Entrega de efectivo pendiente'}`,
            id_cliente: esAlumno ? deudor.id : null,
          },
          movimientos,
          idPersona,
        ),
      );
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.recibo_cobro
           (numero, id_estudiante, id_tutor, fecha, efectivo, qr, referencia_qr, observacion, id_transaccion, id_usuario_creador, saldo_a_favor, queda_a_favor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id_recibo::text AS id`,
        [
          numero,
          esAlumno ? deudor.id : null,
          esAlumno ? null : deudor.id,
          fecha,
          aImporte(efectivo),
          aImporte(qr),
          qr > 0 ? referencia : null,
          cuerpo.observacion?.trim() || null,
          transaccion.id_transaccion,
          idPersona,
          aImporte(aFavor),
          aImporte(queda),
        ],
      )) as Array<{ id: string }>;
      await numerarAsientos(manager);
      return this.lectura.recibo(manager, id);
    });
  }

  /** Cuánto va a cada partida. Pagar de más solo se admite si se confirma que queda a favor. */
  private repartir(
    { aplicar }: CobrarDto,
    pendientes: Partida[],
    pago: { total: number; queda: number; aFavor: number },
  ): Record<string, string> {
    const saldos = new Map(pendientes.map(({ id, saldo }) => [id, aCentavos(saldo)]));
    const deuda = [...saldos.values()].reduce((suma, saldo) => suma + saldo, 0);
    if (deuda === 0) throw conflicto('SIN_DEUDA', 'No tiene nada pendiente de pago.');
    exigirQuedaAFavor(
      { sobra: Math.max(pago.total - deuda, 0), queda: pago.queda, corresponde: deuda, usaOtro: pago.aFavor > 0 },
      (mensaje, campo, datos) => regla('PAGO_MAYOR_A_LA_DEUDA', campo ?? 'efectivo', mensaje, undefined, datos),
    );
    const total = pago.total - pago.queda;
    const reparto: Record<string, string> = {};
    if (!aplicar) {
      let queda = total;
      for (const [id, saldo] of saldos) {
        const parte = Math.min(saldo, queda);
        if (parte) reparto[id] = aImporte(parte);
        queda -= parte;
      }
      return reparto;
    }
    aplicar.forEach(({ id_partida, importe }, index) => {
      const saldo = saldos.get(id_partida);
      if (!saldo || reparto[id_partida]) {
        throw regla('REFERENCIA_INEXISTENTE', 'id_partida', 'Ese saldo ya no está pendiente.', index);
      }
      if (!aCentavos(importe) || aCentavos(importe) > saldo) {
        throw regla('PAGO_MAYOR_A_LA_DEUDA', 'importe', `De ese documento debe Bs ${aImporte(saldo)}.`, index);
      }
      reparto[id_partida] = importe;
    });
    const suma = aplicar.reduce((acumulado, { importe }) => acumulado + aCentavos(importe), 0);
    if (suma !== total) {
      throw regla(
        'PAGO_NO_CUADRA',
        'aplicar',
        `Para la deuda hay Bs ${aImporte(total)} y repartiste Bs ${aImporte(suma)}.`,
      );
    }
    return reparto;
  }

  private async exigirOtraPersona(manager: EntityManager, idPersona: string, idTutor: string): Promise<void> {
    const propio = (await manager.query(`SELECT 1 FROM persona.persona_tutor WHERE id_tutor = $1 AND id_persona = $2`, [
      idTutor,
      idPersona,
    ])) as unknown[];
    if (propio.length) throw separacion('Es tu propio efectivo: tiene que recibirlo otra persona.');
  }
}
