import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { conIndice } from '../../../common/errors/error-negocio';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { BienVendible } from '../../contabilidad/venta-producto/venta-producto.types';
import { VentaProductoRepository } from '../../contabilidad/venta-producto/venta-producto.repository';
import { conflicto, falta, regla } from '../cobros.comun';
import { DE_COBRO, DOCUMENTO } from '../deudas/deudas.lectura';
import { importeDe } from '../dominio/pago-de-cobro';
import { ProductoPaquete, VentaPaquetesService } from '../paquetes/venta-paquetes.service';
import { cargo } from './cargo';
import type { ClaseCargo, RenglonDto, TipoRenglon } from './cobro.dto';
import { LimiteDeRebaja } from './limite-de-rebaja';

/** Un renglón ya comprobado contra la base. Importes en centavos. */
export interface Renglon {
  tipo: TipoRenglon;
  concepto: string;
  importe: number;
  id_partida?: string;
  rebaja?: { importe: number; motivo: string; sobreElLimite: boolean };
  id_cita?: string;
  paquete?: ProductoPaquete & { vence: string | null };
  /** El que este cobro ya había vendido: al corregir se conserva. */
  id_paquete_alumno?: string;
  /** De un paquete, un producto o un cargo, lo que queda debiendo. */
  debe?: number;
  bien?: BienVendible;
  cantidad?: string;
  precio?: number;
  id_castigo?: string;
  clase?: ClaseCargo;
  fecha_origen?: string | null;
}

interface Contexto {
  alumno: string | null;
  fecha: string;
  /** El cobro que se corrige: sus rebajas de antes no cuentan y sus paquetes se conservan. */
  idCobro?: string;
  vendidos?: PaqueteDelCobro[];
  /** Una vista previa solo lee. */
  soloLeer?: boolean;
}

export interface PaqueteDelCobro {
  id: string;
  id_paquete: string;
  nombre: string;
  precio: string;
  estado: string;
  /** Minutos usados, reservados o vencidos. */
  tomados: number;
  numero: string;
}

const UNICO: Partial<Record<TipoRenglon, 'id_partida' | 'id_cita' | 'id_castigo'>> = {
  DEUDA: 'id_partida',
  CLASE: 'id_cita',
  CASTIGADA: 'id_castigo',
};
const CAMPOS: Record<TipoRenglon, string[]> = {
  DEUDA: ['id_partida', 'importe', 'rebaja'],
  CLASE: ['id_cita', 'importe'],
  ANTICIPO: ['importe'],
  PAQUETE: ['id_paquete'],
  PRODUCTO: ['id_bien', 'cantidad', 'precio'],
  CASTIGADA: ['id_castigo', 'importe'],
  CARGO: ['clase', 'concepto', 'importe', 'fecha_origen'],
};

/**
 * Qué se está pagando, comprobado uno por uno. Lo ya cobrado y sin revisar no se ofrece otra vez; la base
 * lo repite al guardar, con la fila bloqueada.
 */
@Injectable()
export class CobroRenglonesService {
  constructor(
    private readonly productos: VentaProductoRepository,
    private readonly paquetes: VentaPaquetesService,
    private readonly limite: LimiteDeRebaja,
  ) {}

  async resolver(db: EntityManager, pedidos: RenglonDto[], contexto: Contexto): Promise<Renglon[]> {
    const vistos = new Set<string>();
    pedidos.forEach((pedido, index) => {
      const { tipo } = pedido;
      const ajeno = Object.entries(pedido).find(
        ([campo, valor]) => campo !== 'tipo' && valor !== undefined && valor !== null && !CAMPOS[tipo].includes(campo),
      );
      if (ajeno) throw regla('REGLA_NO_CUMPLIDA', ajeno[0], `El campo ${ajeno[0]} no va en este renglón.`, index);
      if (tipo !== 'PRODUCTO' && !contexto.alumno) {
        throw regla(
          'REGLA_NO_CUMPLIDA',
          'id_estudiante',
          'Elige al alumno: sin alumno solo se venden productos.',
          index,
        );
      }
      const campo = UNICO[tipo];
      if (!campo) return;
      const llave = `${tipo}:${pedido[campo]}`;
      if (vistos.has(llave)) throw regla('DUPLICADO', campo, 'Eso ya está en otro renglón de este cobro.', index);
      vistos.add(llave);
    });
    const bienes = await this.bienes(db, pedidos, !contexto.soloLeer);
    const vendidos = [...(contexto.vendidos ?? [])];
    const llevados = new Map<string, number>();
    const renglones: Renglon[] = [];
    for (const [index, pedido] of pedidos.entries()) {
      renglones.push(await this.uno(db, pedido, { ...contexto, vendidos }, { index, bienes, llevados }));
    }
    return renglones;
  }

  private async uno(
    db: EntityManager,
    pedido: RenglonDto,
    contexto: Contexto,
    { index, bienes, llevados }: { index: number; bienes: Map<number, BienVendible>; llevados: Map<string, number> },
  ): Promise<Renglon> {
    if (pedido.tipo === 'PAQUETE') {
      if (!pedido.id_paquete) throw falta('id_paquete', 'Elige un paquete del catálogo.', index);
      const previo = contexto.vendidos?.findIndex(({ id_paquete }) => id_paquete === pedido.id_paquete) ?? -1;
      if (previo >= 0) {
        const [{ id, nombre, precio }] = contexto.vendidos?.splice(previo, 1) ?? [];
        return { tipo: 'PAQUETE', concepto: nombre, importe: aCentavos(precio), id_paquete_alumno: id };
      }
      try {
        const paquete = await this.paquetes.delCatalogo(db, pedido.id_paquete, contexto.fecha);
        return { tipo: 'PAQUETE', concepto: paquete.nombre, importe: paquete.precio, paquete };
      } catch (error) {
        throw conIndice(error, index);
      }
    }
    if (pedido.tipo === 'PRODUCTO') return this.producto(db, pedido, index, bienes, llevados);
    const importe = aCentavos(pedido.importe);
    if (!importe) throw falta('importe', 'Escribe cuánto paga.', index);
    if (pedido.tipo === 'ANTICIPO') return { tipo: 'ANTICIPO', concepto: 'Anticipo a cuenta', importe };
    if (pedido.tipo === 'CARGO') return cargo(pedido, importe, contexto.fecha, index);
    if (pedido.tipo === 'DEUDA') return this.deuda(db, pedido, importe, contexto, index);
    if (pedido.tipo === 'CLASE') return this.clase(db, pedido, importe, contexto, index);
    return this.castigada(db, pedido, importe, contexto, index);
  }

  private async bienes(db: EntityManager, pedidos: RenglonDto[], bloquear: boolean) {
    const ids: number[] = [];
    pedidos.forEach(({ tipo, id_bien, cantidad }, index) => {
      if (tipo !== 'PRODUCTO') return;
      if (!id_bien) throw falta('id_bien', 'Elige el producto.', index);
      if (!Number(cantidad)) throw falta('cantidad', 'Escribe cuántos lleva.', index);
      ids.push(Number(id_bien));
    });
    if (!ids.length) return new Map<number, BienVendible>();
    return this.productos.cargarBienes(db, [...new Set(ids)], bloquear);
  }

  private async producto(
    db: EntityManager,
    { id_bien, cantidad = '0', precio: escrito }: RenglonDto,
    index: number,
    bienes: Map<number, BienVendible>,
    llevados: Map<string, number>,
  ): Promise<Renglon> {
    const bien = bienes.get(Number(id_bien)) as BienVendible;
    const precio = aCentavos(escrito) || Math.round(bien.precioReferencia * 100);
    if (!precio) throw falta('precio', `${bien.nombre} no tiene precio en el catálogo: escríbelo.`, index);
    const importe = importeDe(cantidad, precio);
    if (!importe) throw regla('REGLA_NO_CUMPLIDA', 'cantidad', 'Ese renglón no llega a un centavo.', index);
    if (bien.controlaInventario) {
      const antes = llevados.get(String(id_bien)) ?? 0;
      const quedan = bien.cantidadDisponible - (bien.cantidadApartada ?? 0) - antes;
      if (Number(cantidad) > quedan + 1e-9) {
        throw conIndice(
          conflicto('STOCK_INSUFICIENTE', `De ${bien.nombre} quedan ${Math.max(Number(quedan.toFixed(3)), 0)}.`, {
            disponible: String(Math.max(Number(quedan.toFixed(3)), 0)),
          }),
          index,
        );
      }
      llevados.set(String(id_bien), antes + Number(cantidad));
    }
    return { tipo: 'PRODUCTO', concepto: bien.nombre.slice(0, 300), importe, bien, cantidad, precio };
  }

  private async deuda(
    db: EntityManager,
    { id_partida, rebaja: pedida }: RenglonDto,
    importe: number,
    { alumno, fecha, idCobro }: Contexto,
    index: number,
  ): Promise<Renglon> {
    if (!id_partida) throw falta('id_partida', 'Elige qué deuda paga.', index);
    const [partida] = (await db.query(
      `SELECT p.fecha::text, (p.saldo - contabilidad.fn_apartado_partida(p.id_partida))::numeric(12,2)::text AS libre,
              contabilidad.fn_apartado_partida(p.id_partida)::numeric(12,2)::text AS por_revisar,
              ${DOCUMENTO('p.id_transaccion')} AS documento, COALESCE(k.concepto, t.glosa, '') AS glosa
         FROM contabilidad.partida_abierta p JOIN contabilidad.transaccion t USING (id_transaccion) ${DE_COBRO}
        WHERE p.id_partida = $1 AND p.id_estudiante = $2 AND p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.saldo > 0`,
      [id_partida, alumno],
    )) as Array<{ fecha: string; libre: string; por_revisar: string; documento: string; glosa: string }>;
    if (!partida) throw regla('REFERENCIA_INEXISTENTE', 'id_partida', 'Esa deuda ya no está pendiente.', index);
    const libre = partida.libre.startsWith('-') ? 0 : aCentavos(partida.libre);
    const rebajado = aCentavos(pedida?.importe);
    if (importe + rebajado > libre) {
      const espera = aCentavos(partida.por_revisar);
      const mensaje = espera
        ? `De ${partida.documento} quedan Bs ${aImporte(libre)}: otros Bs ${partida.por_revisar} ya se cobraron y están por revisar.`
        : `De ${partida.documento} debe Bs ${aImporte(libre)}.`;
      throw regla('PAGO_MAYOR_A_LA_DEUDA', importe > libre ? 'importe' : 'rebaja', mensaje, index, {
        saldo: aImporte(libre),
        por_revisar: partida.por_revisar,
      });
    }
    if (fecha < partida.fecha) {
      throw regla('FECHA_INVALIDA', 'fecha', `El pago no puede ser anterior a la deuda (${partida.fecha}).`, index);
    }
    let rebaja: Renglon['rebaja'];
    if (pedida && rebajado) {
      const { permitida } = await this.limite.de(db, id_partida, fecha, idCobro);
      rebaja = { importe: rebajado, motivo: pedida.motivo, sobreElLimite: rebajado > permitida };
    }
    // La glosa ya empieza con el número del documento.
    const concepto = partida.glosa.startsWith(partida.documento)
      ? partida.glosa
      : [partida.documento, partida.glosa].filter(Boolean).join(' · ');
    return { tipo: 'DEUDA', concepto: concepto.slice(0, 300), importe, id_partida, rebaja };
  }

  private async clase(
    db: EntityManager,
    { id_cita }: RenglonDto,
    importe: number,
    { alumno }: Contexto,
    index: number,
  ): Promise<Renglon> {
    if (!id_cita) throw falta('id_cita', 'Elige la clase.', index);
    const [clase] = (await db.query(
      `SELECT c.estado, to_char(c.inicio, 'DD/MM/YYYY HH24:MI') AS cuando, COALESCE(m.nombre, 'Clase') AS materia,
              (a.precio - COALESCE(a.descuento_monto, 0) + a.descuento_por_autorizar)::numeric(12,2)::text AS precio,
              COALESCE((SELECT SUM(v.importe) FROM contabilidad.v_anticipo_de_clase v WHERE v.id_cita = c.id_cita AND v.id_estudiante = a.id_estudiante
                           AND v.numero <> contabilidad.fn_documento_en_curso()), 0)::numeric(12,2)::text AS pagado
         FROM servicios_educativos.cita c JOIN servicios_educativos.cita_estudiante a USING (id_cita)
         LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
        WHERE c.id_cita = $1 AND a.id_estudiante = $2 AND a.estado <> 'RETIRADO' AND c.estado_registro = 'Activo'`,
      [id_cita, alumno],
    )) as Array<{ estado: string; cuando: string; materia: string; precio: string; pagado: string }>;
    if (!clase) throw regla('REFERENCIA_INEXISTENTE', 'id_cita', 'Esa clase no es de este alumno.', index);
    if (clase.estado !== 'PROGRAMADA' && clase.estado !== 'EN_CURSO') {
      const mensaje = 'Esa clase ya se cerró o se canceló: si debe algo, está en sus deudas.';
      throw regla('REGLA_NO_CUMPLIDA', 'id_cita', mensaje, index);
    }
    const falta_ = aCentavos(clase.precio) - aCentavos(clase.pagado);
    if (importe > falta_) {
      const mensaje =
        falta_ > 0
          ? `Para esa clase faltan Bs ${aImporte(falta_)}. Lo demás ponlo como anticipo.`
          : 'Esa clase ya está pagada por adelantado.';
      throw regla('PAGO_MAYOR_A_LA_CLASE', 'importe', mensaje, index, { faltan: aImporte(Math.max(falta_, 0)) });
    }
    const concepto = `Anticipo de ${clase.materia} · ${clase.cuando}`;
    return { tipo: 'CLASE', concepto: concepto.slice(0, 300), importe, id_cita };
  }

  private async castigada(
    db: EntityManager,
    { id_castigo }: RenglonDto,
    importe: number,
    { alumno, fecha }: Contexto,
    index: number,
  ): Promise<Renglon> {
    if (!id_castigo) throw falta('id_castigo', 'Elige qué deuda castigada paga.', index);
    const [castigo] = (await db.query(
      `SELECT g.numero, g.fecha::text, (g.importe - COALESCE((SELECT SUM(r.importe) FROM contabilidad.cobro_caja_renglon r
                JOIN contabilidad.cobro_caja c USING (id_cobro, version)
               WHERE r.id_castigo = g.id_castigo AND c.estado <> 'ANULADO' AND c.numero <> contabilidad.fn_documento_en_curso()), 0))::numeric(12,2)::text AS saldo
         FROM contabilidad.castigo_deuda g WHERE g.id_castigo = $1 AND g.id_estudiante = $2 AND g.estado = 'APROBADO'`,
      [id_castigo, alumno],
    )) as Array<{ numero: string; fecha: string; saldo: string }>;
    if (!castigo) throw regla('REFERENCIA_INEXISTENTE', 'id_castigo', 'Esa deuda castigada ya no existe.', index);
    if (importe > aCentavos(castigo.saldo)) {
      throw regla('PAGO_MAYOR_A_LA_DEUDA', 'importe', `De ${castigo.numero} quedan Bs ${castigo.saldo}.`, index);
    }
    if (fecha < castigo.fecha) {
      throw regla('FECHA_INVALIDA', 'fecha', `El pago no puede ser anterior al castigo (${castigo.fecha}).`, index);
    }
    return { tipo: 'CASTIGADA', concepto: `Deuda castigada ${castigo.numero}`, importe, id_castigo };
  }
}
