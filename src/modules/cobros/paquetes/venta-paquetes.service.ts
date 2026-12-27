import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { ReglasService } from '../../agenda/servicios/reglas.service';
import {
  bloquearAlumnos,
  conflicto,
  exigirClave,
  falta,
  fechaDeDocumento,
  hoyDe,
  noEncontrado,
  regla,
  siguienteNumero,
  versionDeFila,
} from '../cobros.comun';
import { exigirQuedaAFavor, referenciaDeQr } from '../dominio/cuadre';
import { exigirSinRepetir } from '../posible-repetido';
import { asignarQr } from '../pagos-qr/reparto-qr';
import { cobrarEnCaja, deshacerEnCaja, tiendaDeQuienVende } from './caja-paquetes';
import type { CorregirPaqueteDto, PagoPaqueteDto, VenderPaqueteDto } from './paquetes.dto';
import { PaquetesLectura } from './paquetes.lectura';
import { exigirSinCobro, exigirSuyo, SesionPaquetes } from './sesion-paquetes';

/** Como se dice: 48 min, 10 h, 1 h 30 min. */
function enHoras(minutos: number): string {
  const [horas, resto] = [Math.floor(minutos / 60), minutos % 60];
  return [horas ? `${horas} h` : '', resto ? `${resto} min` : ''].filter(Boolean).join(' ');
}

export interface ProductoPaquete {
  id: string | null;
  nombre: string;
  minutos: number;
  precio: number;
  /** 0: no vence. */
  dias: number;
}

/** Lo que se guarda al vender. Importes en centavos. */
interface Venta {
  idEstudiante: string;
  fecha: string;
  vence: string | null;
  idTienda: number | null;
  observacion: string | null;
  idPersona: string;
  pago: { efectivo: number; qr: number; debe: number; queda: number; referencia: string | null };
  /** El cobro que lo vende: su dinero está ahí y aquí solo se anota lo que queda debiendo. */
  idCobro?: string;
}

/** Vender un paquete y corregir una venta observada. Aquí no se asienta nada: lo confirma el contador. */
@Injectable()
export class VentaPaquetesService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly lectura: PaquetesLectura,
    private readonly reglas: ReglasService,
  ) {}

  vender(sesion: SesionPaquetes, cuerpo: VenderPaqueteDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const { idPersona } = sesion;
    return this.idempotencia.ejecutar('paquete.vender', solicitud, cuerpo, async (manager) => {
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
      // Mejor enterarse al cobrar que cuando contabilidad quiera confirmarlo.
      await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fecha]);
      const producto = await this.producto(manager, sesion, cuerpo, fecha);
      const pago = this.pago(cuerpo, producto.precio);
      if (cuerpo.vence !== undefined && !sesion.veTodos) {
        throw regla('REGLA_NO_CUMPLIDA', 'vence', 'El vencimiento es el del catálogo. Otro lo pone administración.');
      }
      const vence = await this.vencimiento(manager, cuerpo.vence, producto, fecha);
      const idTienda = await tiendaDeQuienVende(manager, sesion, cuerpo.id_tienda);

      await this.exigirAlumno(manager, cuerpo.id_estudiante);
      await bloquearAlumnos(manager, [cuerpo.id_estudiante]);
      await exigirSinRepetir(manager, 'PAQUETE', cuerpo.es_otra, [
        ...[cuerpo.id_estudiante, producto.id, producto.minutos, aImporte(producto.precio), fecha],
      ]);
      const numero = await siguienteNumero(manager, 'PQ', fecha);
      await asignarQr(manager, numero, idPersona, [
        { referencia: pago.referencia ?? '', importe: pago.qr, total: cuerpo.qr_total },
      ]);
      const id = await this.insertar(manager, numero, producto, {
        ...{ idEstudiante: cuerpo.id_estudiante, fecha, vence, idTienda, idPersona, pago },
        observacion: cuerpo.observacion?.trim() || null,
      });
      await cobrarEnCaja(manager, id, fecha, idPersona);
      return this.lectura.conKardex(manager, sesion, id);
    });
  }

  /** Solo cómo se pagó, y solo si contabilidad lo observó. Otro alumno u otras horas es otra venta. */
  corregir(sesion: SesionPaquetes, id: string, cuerpo: CorregirPaqueteDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const { idPersona } = sesion;
    return this.idempotencia.ejecutar('paquete.corregir', solicitud, { id, ...cuerpo }, async (manager) => {
      const antes = await this.lectura.uno(manager, id);
      exigirSuyo(sesion, antes);
      await bloquearAlumnos(manager, [antes.alumno.id]);
      const fila = await this.lectura.uno(manager, id);
      if (fila.version_fila !== cuerpo.version_fila) {
        throw versionDeFila(await this.lectura.conKardex(manager, sesion, id));
      }
      exigirSinCobro(fila);
      if (fila.estado !== 'OBSERVADO') {
        throw conflicto('TRANSICION_NO_PERMITIDA', `El paquete ${fila.numero} no está observado: no hay qué corregir.`);
      }
      const pago = this.pago(cuerpo, aCentavos(fila.precio));
      await asignarQr(manager, fila.numero, idPersona, [
        { referencia: pago.referencia ?? '', importe: pago.qr, total: cuerpo.qr_total },
      ]);
      const hoy = await hoyDe(manager);
      const cambia = pago.efectivo !== aCentavos(fila.efectivo) || pago.qr !== aCentavos(fila.qr);
      if (cambia) await deshacerEnCaja(manager, id, { fecha: hoy, idPersona });
      await manager.query(
        `UPDATE contabilidad.paquete_alumno SET efectivo = $2, qr = $3, referencia_qr = $4, debe = $5, id_usuario_modificacion = $6, queda_a_favor = $7
          WHERE id_paquete_alumno = $1`,
        [
          ...[id, aImporte(pago.efectivo), aImporte(pago.qr), pago.referencia, aImporte(pago.debe), idPersona],
          aImporte(pago.queda),
        ],
      );
      if (cambia) await cobrarEnCaja(manager, id, hoy, idPersona);
      await manager.query(
        `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, motivo, id_usuario)
         VALUES ($1, 'CORRECCION', 0, $2, $3, $4)`,
        [id, hoy, cuerpo.motivo?.trim() || null, idPersona],
      );
      return this.lectura.conKardex(manager, sesion, id);
    });
  }

  /** Un paquete del catálogo, con el día en que vencería si se vende esa fecha. */
  async delCatalogo(manager: EntityManager, idPaquete: string, fecha: string) {
    const producto = await this.producto(manager, { veTodos: false }, { id_paquete: idPaquete }, fecha);
    return { ...producto, vence: await this.vencimiento(manager, undefined, producto, fecha) };
  }

  /** Dentro de un cobro de caja. Con el alumno bloqueado; lo revisa quien revise ese cobro. */
  async venderEnCobro(
    manager: EntityManager,
    producto: ProductoPaquete,
    datos: Omit<Venta, 'pago' | 'idTienda' | 'observacion'> & { debe: number },
  ): Promise<string> {
    const { debe, ...venta } = datos;
    const numero = await siguienteNumero(manager, 'PQ', venta.fecha);
    const pago = { efectivo: 0, qr: 0, debe, queda: 0, referencia: null };
    return this.insertar(manager, numero, producto, { ...venta, idTienda: null, observacion: null, pago });
  }

  private async insertar(manager: EntityManager, numero: string, producto: ProductoPaquete, venta: Venta) {
    const { pago } = venta;
    const [{ id }] = (await manager.query(
      `INSERT INTO contabilidad.paquete_alumno
         (numero, id_estudiante, id_paquete, nombre, minutos, precio, efectivo, qr, referencia_qr, debe, fecha_venta, vence,
          id_tienda, observacion, id_usuario_creador, queda_a_favor, id_cobro)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id_paquete_alumno::text AS id`,
      [
        ...[numero, venta.idEstudiante, producto.id, producto.nombre, producto.minutos, aImporte(producto.precio)],
        ...[aImporte(pago.efectivo), aImporte(pago.qr), pago.referencia, aImporte(pago.debe), venta.fecha, venta.vence],
        ...[venta.idTienda, venta.observacion, venta.idPersona, aImporte(pago.queda), venta.idCobro ?? null],
      ],
    )) as Array<{ id: string }>;
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, valor, fecha, id_usuario)
       VALUES ($1, 'COMPRA', $2, $3, $4, $5)`,
      [id, producto.minutos, aImporte(producto.precio), venta.fecha, venta.idPersona],
    );
    return id;
  }

  private pago(cuerpo: PagoPaqueteDto, precio: number) {
    const [efectivo, qr, debe] = [cuerpo.efectivo, cuerpo.qr, cuerpo.debe].map(aCentavos);
    const queda = aCentavos(cuerpo.queda_a_favor);
    const sobra = efectivo + qr + debe - precio;
    if (sobra < 0) {
      const mensaje = `Lo pagado suma Bs ${aImporte(precio + sobra)} y el paquete vale Bs ${aImporte(precio)}.`;
      throw regla('PAGO_NO_CUADRA', 'efectivo', mensaje, undefined, { faltan: aImporte(-sobra) });
    }
    exigirQuedaAFavor({ sobra, queda, corresponde: precio, usaOtro: debe > 0 }, (mensaje, campo, datos) =>
      regla('PAGO_NO_CUADRA', campo ?? 'efectivo', mensaje, undefined, datos),
    );
    return { efectivo, qr, debe, queda, referencia: referenciaDeQr(cuerpo.referencia_qr, qr) };
  }

  private async producto(
    manager: EntityManager,
    sesion: Pick<SesionPaquetes, 'veTodos'>,
    cuerpo: Pick<VenderPaqueteDto, 'id_paquete' | 'minutos' | 'precio'>,
    fecha: string,
  ): Promise<ProductoPaquete> {
    const { vigencia_paquete_dias: porDefecto } = await this.reglas.vigente(manager, fecha);
    if (!cuerpo.id_paquete) {
      if (!sesion.veTodos)
        throw falta('id_paquete', 'Elige un paquete del catálogo. Uno a medida lo vende administración.');
      if (!cuerpo.minutos) throw falta('minutos', 'Elige un paquete del catálogo o indica cuántos minutos lleva.');
      if (!aCentavos(cuerpo.precio)) throw falta('precio', 'Indica el precio del paquete.');
      return {
        id: null,
        nombre: `Paquete de ${enHoras(cuerpo.minutos)}`,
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
    { dias }: ProductoPaquete,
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
