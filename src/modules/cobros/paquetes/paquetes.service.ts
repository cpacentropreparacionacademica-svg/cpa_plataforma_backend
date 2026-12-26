import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { conIndice } from '../../../common/errors/error-negocio';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { ReglasService } from '../../agenda/servicios/reglas.service';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import {
  anotarReferencia,
  bloquearAlumnos,
  conflicto,
  exigirClave,
  falta,
  fechaDeDocumento,
  hoyDe,
  noEncontrado,
  numerarAsientos,
  regla,
  siguienteNumero,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import type { ProrrogarPaqueteDto, VencerPaquetesDto, VenderPaqueteDto } from './paquetes.dto';
import { PaquetesLectura } from './paquetes.lectura';

interface Producto {
  id: string | null;
  nombre: string;
  minutos: number;
  precio: number;
  /** 0: no vence. */
  dias: number;
}

/** Vender, prorrogar y dar por vencidas las horas de un paquete. Anular es revertir su asiento. */
@Injectable()
export class PaquetesService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asientos: AsientoService,
    private readonly cuentas: CuentasCobrosService,
    private readonly lectura: PaquetesLectura,
    private readonly reglas: ReglasService,
  ) {}

  /** Lo cobrado todavía no es ingreso: el centro debe las horas. */
  vender(idPersona: string, cuerpo: VenderPaqueteDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('paquete.vender', solicitud, cuerpo, async (manager) => {
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
      const producto = await this.producto(manager, cuerpo, fecha);
      const [efectivo, qr, debe] = [cuerpo.efectivo, cuerpo.qr, cuerpo.debe].map(aCentavos);
      if (efectivo + qr + debe !== producto.precio) {
        throw regla(
          'PAGO_NO_CUADRA',
          'efectivo',
          `Lo pagado suma Bs ${aImporte(efectivo + qr + debe)} y el paquete vale Bs ${aImporte(producto.precio)}.`,
        );
      }
      const referencia = cuerpo.referencia_qr?.trim() || null;
      if (qr > 0 && !referencia) throw falta('referencia_qr', 'Escribe el número de comprobante del QR.');
      const vence = await this.vencimiento(manager, cuerpo.vence, producto, fecha);

      await this.exigirAlumno(manager, cuerpo.id_estudiante);
      await bloquearAlumnos(manager, [cuerpo.id_estudiante]);
      const numero = await siguienteNumero(manager, 'PQ', fecha);
      if (qr > 0 && referencia) await anotarReferencia(manager, referencia, numero);
      const idTransaccion = await this.asentar(manager, idPersona, {
        fecha,
        tipo: 'VENTA_PAQUETE',
        glosa: `${numero} · ${producto.nombre}`,
        alumno: cuerpo.id_estudiante,
        movimientos: [
          { id_cuenta: efectivo && (await this.cuentas.operativa(manager, 'CAJA')), debe: efectivo, haber: 0 },
          { id_cuenta: qr && (await this.cuentas.operativa(manager, 'BANCO_QR')), debe: qr, haber: 0 },
          { id_cuenta: debe && (await this.cuentas.de(manager, 'CXC_ALUMNO', cuerpo.id_estudiante)), debe, haber: 0 },
          {
            id_cuenta: await this.cuentas.de(manager, 'PAQUETE', cuerpo.id_estudiante),
            debe: 0,
            haber: producto.precio,
          },
        ],
      });
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.paquete_alumno
           (numero, id_estudiante, id_paquete, nombre, minutos, precio, efectivo, qr, referencia_qr, debe, fecha_venta, vence,
            id_transaccion, observacion, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id_paquete_alumno::text AS id`,
        [
          numero,
          cuerpo.id_estudiante,
          producto.id,
          producto.nombre,
          producto.minutos,
          aImporte(producto.precio),
          aImporte(efectivo),
          aImporte(qr),
          qr > 0 ? referencia : null,
          aImporte(debe),
          fecha,
          vence,
          idTransaccion,
          cuerpo.observacion?.trim() || null,
          idPersona,
        ],
      )) as Array<{ id: string }>;
      await manager.query(
        `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, valor, fecha, id_transaccion, id_usuario)
         VALUES ($1, 'COMPRA', $2, $3, $4, $5, $6)`,
        [id, producto.minutos, aImporte(producto.precio), fecha, idTransaccion, idPersona],
      );
      await numerarAsientos(manager);
      return this.lectura.conKardex(manager, id);
    });
  }

  prorrogar(idPersona: string, id: string, cuerpo: ProrrogarPaqueteDto, solicitud: SolicitudIdempotente) {
    return this.idempotencia.ejecutar('paquete.prorrogar', solicitud, { id, ...cuerpo }, async (manager) => {
      const vence = exigirFecha(cuerpo.vence, 'vence');
      const { alumno } = await this.lectura.uno(manager, id);
      await bloquearAlumnos(manager, [alumno.id]);
      const paquete = await this.lectura.uno(manager, id);
      if (paquete.estado === 'ANULADO' || paquete.estado === 'AGOTADO') {
        throw conflicto('PAQUETE_CERRADO', `El paquete ${paquete.numero} ya no tiene horas por usar.`);
      }
      if (!paquete.vence) throw conflicto('PAQUETE_CERRADO', `El paquete ${paquete.numero} no vence.`);
      if (vence <= paquete.vence) {
        throw regla('REGLA_NO_CUMPLIDA', 'vence', `La nueva fecha debe ser posterior al ${paquete.vence}.`);
      }
      await manager.query(
        `UPDATE contabilidad.paquete_alumno SET vence = $2, id_usuario_modificacion = $3 WHERE id_paquete_alumno = $1`,
        [id, vence, idPersona],
      );
      await manager.query(
        `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, motivo, id_usuario)
         VALUES ($1, 'PRORROGA', 0, $2, $3, $4)`,
        [id, await hoyDe(manager), `Del ${paquete.vence} al ${vence}: ${cuerpo.motivo}`.slice(0, 200), idPersona],
      );
      return this.lectura.conKardex(manager, id);
    });
  }

  /**
   * Las horas vencidas dejan de poder usarse solas, el día que toca. Que ese dinero pase a ser
   * ingreso lo decide el contador aquí. Lo reservado por una clase sin confirmar no se toca.
   */
  vencer(idPersona: string, cuerpo: VencerPaquetesDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const ids = [...new Set(cuerpo.paquetes)];
    return this.idempotencia.ejecutar('paquete.vencer', solicitud, cuerpo, async (manager) => {
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
      const alumnos = new Set<string>();
      for (const id of ids) alumnos.add((await this.lectura.uno(manager, id)).alumno.id);
      await bloquearAlumnos(manager, alumnos);
      for (const [index, id] of ids.entries()) {
        try {
          await this.vencerUno(manager, idPersona, id, fecha);
        } catch (error) {
          throw conIndice(error, index);
        }
      }
      await numerarAsientos(manager);
      const paquetes = [];
      for (const id of ids) paquetes.push(await this.lectura.uno(manager, id));
      return { paquetes };
    });
  }

  private async vencerUno(manager: EntityManager, idPersona: string, id: string, fecha: string): Promise<void> {
    const paquete = await this.lectura.uno(manager, id);
    const libres = paquete.minutos - paquete.reservados - paquete.usados - paquete.vencidos;
    if (paquete.estado === 'ANULADO' || !paquete.vence || paquete.vence >= fecha || libres === 0) {
      throw conflicto('PAQUETE_SIN_VENCER', `El paquete ${paquete.numero} no tiene horas vencidas al ${fecha}.`);
    }
    const [{ valor }] = (await manager.query(
      `SELECT contabilidad.fn_paquete_valor(precio, minutos, usados + vencidos, valor_usado, $2)::text AS valor
         FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1 FOR UPDATE`,
      [id, libres],
    )) as Array<{ valor: string }>;
    const centavos = aCentavos(valor);
    const idTransaccion = centavos
      ? await this.asentar(manager, idPersona, {
          fecha,
          tipo: 'PAQUETE_VENCIDO',
          glosa: `${paquete.numero} · ${libres} minutos vencidos el ${paquete.vence}`,
          alumno: paquete.alumno.id,
          movimientos: [
            { id_cuenta: await this.cuentas.de(manager, 'PAQUETE', paquete.alumno.id), debe: centavos, haber: 0 },
            { id_cuenta: await this.cuentas.operativa(manager, 'VENCIDO'), debe: 0, haber: centavos },
          ],
        })
      : null;
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, id_transaccion, id_usuario)
       VALUES ($1, 'VENCIMIENTO', $2, $3, $4, $5)`,
      [id, libres, fecha, idTransaccion, idPersona],
    );
  }

  private async asentar(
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

  private async producto(manager: EntityManager, cuerpo: VenderPaqueteDto, fecha: string): Promise<Producto> {
    const { vigencia_paquete_dias: porDefecto } = await this.reglas.vigente(manager, fecha);
    if (!cuerpo.id_paquete) {
      if (!cuerpo.minutos) throw falta('minutos', 'Elige un paquete del catálogo o indica cuántos minutos lleva.');
      if (!aCentavos(cuerpo.precio)) throw falta('precio', 'Indica el precio del paquete.');
      const horas = Math.round((cuerpo.minutos / 60) * 100) / 100;
      return {
        id: null,
        nombre: `Paquete de ${horas} h`,
        minutos: cuerpo.minutos,
        precio: aCentavos(cuerpo.precio),
        dias: porDefecto,
      };
    }
    const [catalogo] = (await manager.query(
      `SELECT nombre_paquete AS nombre, cantidad_horas_paquete * 60 AS minutos, precio_paquete::text AS precio, vigencia_dias AS dias
         FROM servicios_educativos.paquetes_producto_educativo WHERE id_paquete = $1 AND estado_registro IS NOT FALSE`,
      [cuerpo.id_paquete],
    )) as Array<{ nombre: string; minutos: number; precio: string; dias: number | null }>;
    if (!catalogo) throw regla('REFERENCIA_INEXISTENTE', 'id_paquete', 'Ese paquete ya no está en el catálogo.');
    // El catálogo manda: un precio distinto sería un descuento sin autorización.
    if (cuerpo.minutos || cuerpo.precio) {
      throw regla(
        'REGLA_NO_CUMPLIDA',
        cuerpo.precio ? 'precio' : 'minutos',
        'Las horas y el precio son los del catálogo.',
      );
    }
    if (!aCentavos(catalogo.precio))
      throw regla('REGLA_NO_CUMPLIDA', 'id_paquete', 'Ese paquete no tiene precio en el catálogo.');
    return {
      id: cuerpo.id_paquete,
      nombre: catalogo.nombre.slice(0, 120),
      minutos: catalogo.minutos,
      precio: aCentavos(catalogo.precio),
      dias: catalogo.dias ?? porDefecto,
    };
  }

  private async vencimiento(
    manager: EntityManager,
    pedido: string | null | undefined,
    { dias }: Producto,
    fecha: string,
  ): Promise<string | null> {
    if (pedido === null || (pedido === undefined && dias === 0)) return null;
    if (pedido) {
      const vence = exigirFecha(pedido, 'vence');
      if (vence < fecha) throw regla('REGLA_NO_CUMPLIDA', 'vence', 'El paquete no puede vencer antes de venderse.');
      return vence;
    }
    const [{ vence }] = (await manager.query(`SELECT ($1::date + $2::int)::text AS vence`, [fecha, dias])) as Array<{
      vence: string;
    }>;
    return vence;
  }

  private async exigirAlumno(manager: EntityManager, id: string): Promise<void> {
    const filas = (await manager.query(
      `SELECT 1 FROM persona.persona_estudiante WHERE id_persona = $1 AND estado_registro IS NOT FALSE`,
      [id],
    )) as unknown[];
    if (!filas.length) throw noEncontrado('No se encontró al alumno.');
  }
}
