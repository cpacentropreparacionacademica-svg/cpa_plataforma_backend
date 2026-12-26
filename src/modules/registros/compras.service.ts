import { HttpStatus, Injectable } from '@nestjs/common';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { DineroService, Linea, Salida } from './dinero.service';
import { Cuerpo, PANTALLA_ANTERIOR } from './dominio/cuerpo';
import { aTexto, importeObligatorio, PagoDeCompra, repartirPago } from './dominio/importe';
import { ExistenciasService } from './existencias.service';
import { ProveedoresService } from './proveedores.service';
import { activo, comparable, Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

/** VENTA entra a existencias; USO es gasto; ACTIVO es mobiliario o equipo. */
const DESTINOS = ['VENTA', 'USO', 'ACTIVO'] as const;
type Destino = (typeof DESTINOS)[number];

interface Comprado {
  destino: Destino;
  detalle: string;
  cantidad: number | null;
  total: number;
  /** Lo que vale en existencias: lo que es para usar ya es gasto y entra sin valor. */
  enExistencias: number;
  producto?: Fila;
  cuenta: number;
  clasificacion: string | null;
}

/** Lo que el centro compra: qué era, cómo se pagó y su asiento. */
@Injectable()
export class ComprasService {
  constructor(
    private readonly registro: RegistroService,
    private readonly dinero: DineroService,
    private readonly existencias: ExistenciasService,
    private readonly proveedores: ProveedoresService,
  ) {}

  async registrar(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('compra', datos, solicitud, async (tarea, cuerpo) => {
      const destino = cuerpo.opcionObligatoria('destino', DESTINOS, PANTALLA_ANTERIOR);
      const total = importeObligatorio(cuerpo, 'costo_total', 'Escribe cuánto costó todo.', destino !== 'VENTA');
      const fecha = await this.dinero.fecha(tarea, cuerpo, 'fecha_compra');
      const fechas = {
        vence: this.noAntes(cuerpo, 'fecha_vencimiento', fecha, 'Vence antes de la compra. Revisa la fecha.'),
        limite: this.noAntes(cuerpo, 'fecha_limite', fecha, 'La fecha para pagar es anterior a la compra.'),
      };
      const pago = repartirPago(cuerpo, total);
      const caja = await this.dinero.caja(tarea, cuerpo, pago.efectivo, fecha);
      const proveedor = await this.proveedores.elegir(tarea, cuerpo);
      if (pago.porPagar && !proveedor) cuerpo.falta('id_proveedor', 'Elige a quién se le queda debiendo.');

      const comprado = await this.comprado(tarea, cuerpo, destino, total);
      if (!cuerpo.si('es_otra')) await this.exigirSinRepetir(tarea, cuerpo, comprado, { fecha, proveedor });
      const numero = await this.dinero.numero(tarea.manager, 'CO', fecha);
      const porPagar = pago.porPagar ? await this.dinero.cuenta(tarea.manager, 'PASIVO_PROVEEDORES') : null;
      const asiento = await this.asentar(tarea, {
        numero,
        fecha,
        proveedor,
        comprado,
        pago,
        cuentaPorPagar: porPagar,
        salida: { ...pago, caja },
      });
      const entrada = await this.entrar(tarea, comprado, { fecha, vence: fechas.vence, proveedor, asiento });
      const [{ id_compra }] = (await tarea.manager.query(
        `INSERT INTO contabilidad.compra (numero, fecha, destino, id_proveedor, detalle, cantidad, id_bien, id_lote, id_movimiento,
           clasificacion, id_cuenta, total, efectivo, banco, por_pagar, id_cuenta_por_pagar, fecha_limite, id_transaccion, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id_compra`,
        [
          numero,
          fecha,
          destino,
          proveedor,
          comprado.detalle,
          comprado.cantidad,
          comprado.producto?.id_bien ?? null,
          entrada.lote,
          entrada.movimiento,
          comprado.clasificacion,
          comprado.cuenta,
          ...[total, pago.efectivo, pago.banco, pago.porPagar].map(aTexto),
          porPagar,
          pago.porPagar ? fechas.limite : null,
          asiento,
          tarea.actor ?? null,
        ],
      )) as Fila[];
      return {
        id_compra: String(id_compra),
        numero,
        id_transaccion: asiento,
        destino,
        detalle: comprado.detalle,
        cantidad: comprado.cantidad,
        total: total / 100,
        por_pagar: pago.porPagar / 100,
        caja_cerrada: await this.dinero.cajaCerrada(tarea.manager, asiento),
        ...(comprado.producto && {
          id_bien: String(comprado.producto.id_bien),
          producto: comprado.producto.nombre,
          codigo: comprado.producto.sku,
          existencias: await this.existencias.cuantasHay(tarea, comprado.producto.id_bien),
        }),
      };
    });
    return { success: true, message: `Compra ${data.numero} registrada.`, data };
  }

  private async comprado(tarea: Tarea, cuerpo: Cuerpo, destino: Destino, total: number): Promise<Comprado> {
    const conProducto = destino === 'VENTA' || Boolean(cuerpo.id('id_bien') ?? cuerpo.parte('producto'));
    const cantidad = cuerpo.entero('cantidad', 1, 1_000_000);
    if (destino === 'ACTIVO' && conProducto)
      throw cuerpo.error(
        'id_bien',
        'El mobiliario y los equipos no son productos de la tienda. Escribe qué compraste.',
        'DESTINO_NO_CORRESPONDE',
        UNPROCESSABLE_ENTITY,
      );
    if (!conProducto) {
      const detalle = cuerpo.textoObligatorio('detalle', 200, 'Escribe qué se compró.');
      const tipo = await this.dinero.clasificacion(tarea, cuerpo, [destino === 'USO' ? 'GASTO' : 'ACTIVO']);
      return { destino, detalle, cantidad, total, enExistencias: 0, cuenta: tipo.cuenta, clasificacion: tipo.codigo };
    }
    if (!cantidad) return cuerpo.falta('cantidad', 'Escribe cuántas unidades llegaron.');
    const tipo = destino === 'USO' ? await this.dinero.clasificacion(tarea, cuerpo, ['GASTO']) : null;
    const enExistencias = tipo ? 0 : total;
    const producto = await this.producto(tarea, cuerpo, {
      seVende: !tipo,
      unitario: (enExistencias / 100 / cantidad).toFixed(4),
    });
    return {
      destino,
      detalle: String(producto.nombre),
      cantidad,
      total,
      enExistencias,
      producto,
      cuenta: tipo?.cuenta ?? (await this.existencias.cuentaExistencias(tarea, producto)),
      clasificacion: tipo?.codigo ?? null,
    };
  }

  /** Dos personas anotando la misma boleta: la segunda espera, lo ve y decide. */
  private async exigirSinRepetir(
    tarea: Tarea,
    cuerpo: Cuerpo,
    { destino, detalle, cantidad, total, enExistencias, producto }: Comprado,
    { fecha, proveedor }: { fecha: string; proveedor: string | null },
  ): Promise<void> {
    await this.registro.deAUno(tarea, `compra ${fecha} ${total}`);
    const iguales = (await tarea.manager.query(
      `SELECT 1 FROM contabilidad.compra c
        WHERE c.estado = 'VIGENTE' AND c.fecha = $1 AND c.id_proveedor IS NOT DISTINCT FROM $2::int
          AND c.cantidad IS NOT DISTINCT FROM $3::int AND c.total = $4::numeric AND c.destino = $5
          AND c.id_bien IS NOT DISTINCT FROM $6::bigint AND ${comparable('c.detalle')} = ${comparable('$7::text')}
        UNION ALL
       SELECT 1 FROM inventario.bien_lote l
        WHERE l.id_bien = $6::bigint AND l.fecha_compra = $1 AND l.id_proveedor_compra IS NOT DISTINCT FROM $2::int
          AND l.cantidad_compra = $3::int AND l.costo_compra_unitario = round($8::numeric / $3::int, 4) AND ${activo('l')}
        LIMIT 1`,
      [fecha, proveedor, cantidad, aTexto(total), destino, producto?.id_bien ?? null, detalle, aTexto(enExistencias)],
    )) as unknown[];
    if (!iguales.length) return;
    throw cuerpo.error(
      'es_otra',
      'Ya está registrada una compra igual: lo mismo, el mismo día y por el mismo monto. Confirma solo si es otra.',
      'YA_EXISTE',
      CONFLICT,
    );
  }

  private async asentar(
    tarea: Tarea,
    compra: {
      numero: string;
      fecha: string;
      proveedor: string | null;
      comprado: Comprado;
      pago: PagoDeCompra;
      cuentaPorPagar: number | null;
      salida: Salida;
    },
  ): Promise<string | null> {
    const { comprado, fecha, pago } = compra;
    if (!comprado.total) {
      await this.dinero.exigirMesAbierto(tarea.manager, fecha);
      return null;
    }
    const lineas: Linea[] = [
      { cuenta: comprado.cuenta, debe: comprado.total },
      ...(await this.dinero.lineasDeSalida(tarea.manager, compra.salida)),
      ...(compra.cuentaPorPagar ? [{ cuenta: compra.cuentaPorPagar, haber: pago.porPagar }] : []),
    ];
    const cuantos = comprado.cantidad ? `${comprado.cantidad} × ` : '';
    return this.dinero.contabilizar(tarea, {
      tipo: 'BIEN',
      subTipo: 'COMPRA',
      fecha,
      glosa: `Compra ${compra.numero}: ${cuantos}${comprado.detalle}`,
      lineas,
      referencias: { id_bien: comprado.producto?.id_bien, id_proveedor: compra.proveedor },
      salida: compra.salida,
    });
  }

  /** Suma las existencias por el mismo importe que se cargó en el asiento. */
  private async entrar(
    { manager, actor }: Tarea,
    { producto, cantidad, enExistencias }: Comprado,
    compra: { fecha: string; vence: string | null; proveedor: string | null; asiento: string | null },
  ): Promise<{ lote: string | null; movimiento: string | null }> {
    if (!producto) return { lote: null, movimiento: null };
    const costo = aTexto(enExistencias);
    if (producto.controla_inventario_loteable) {
      const [{ id_lote }] = (await manager.query(
        `INSERT INTO inventario.bien_lote (id_bien, lote_codigo, fecha_compra, id_proveedor_compra, cantidad_compra,
           costo_compra_unitario, costo_compra_total, fecha_vencimiento, id_usuario_creador)
         SELECT $1, to_char($2::date, 'YYYYMMDD') || '-' || (COALESCE(max(substring(lote_codigo from '^\\d{8}-(\\d{1,6})$')::int), 0) + 1),
                $2, $3, $4, round($5::numeric / $4::int, 4), $5::numeric, $6, $7
           FROM inventario.bien_lote WHERE id_bien = $1 AND lote_codigo LIKE to_char($2::date, 'YYYYMMDD') || '-%' RETURNING id_lote`,
        [producto.id_bien, compra.fecha, compra.proveedor, cantidad, costo, compra.vence, actor ?? null],
      )) as Fila[];
      return { lote: String(id_lote), movimiento: null };
    }
    await this.registro.exigir({ manager, actor }, 'INVENTARIO.MOVIMIENTO_DETALLE.CREATE', 'mover existencias');
    const [{ id_movimiento }] = (await manager.query(
      `INSERT INTO inventario.movimiento_detalle
         (id_bien, cantidad, tipo_movimiento, costo_unitario, costo_total, fecha_movimiento, id_transaccion, id_usuario_creador)
       VALUES ($1, $2::numeric, 'ENTRADA', round($3::numeric / $2::numeric, 6), $3::numeric,
               $4::date::timestamp AT TIME ZONE 'America/La_Paz', $5, $6) RETURNING id_movimiento`,
      [producto.id_bien, cantidad, costo, compra.fecha, enExistencias ? compra.asiento : null, actor ?? null],
    )) as Fila[];
    return { lote: null, movimiento: String(id_movimiento) };
  }

  private noAntes(cuerpo: Cuerpo, campo: string, fecha: string, mensaje: string): string | null {
    const valor = cuerpo.fecha(campo);
    if (!valor || valor >= fecha) return valor;
    throw cuerpo.error(campo, mensaje, 'FECHA_INVALIDA', UNPROCESSABLE_ENTITY);
  }

  private async producto(tarea: Tarea, cuerpo: Cuerpo, compra: { seVende: boolean; unitario: string }): Promise<Fila> {
    const elegido = cuerpo.id('id_bien');
    if (elegido) {
      const producto = await this.existencias.bloquearProducto(tarea, cuerpo, elegido);
      if (Boolean(producto.es_producto_tienda) === compra.seVende) return producto;
      throw cuerpo.error(
        'id_bien',
        compra.seVende
          ? 'Ese producto no se vende en la tienda. Elige «Para usar», o márcalo a la venta en su ficha.'
          : 'Ese producto es de la tienda. Elige «Para vender», o escribe qué compraste sin elegirlo.',
        'DESTINO_NO_CORRESPONDE',
        UNPROCESSABLE_ENTITY,
      );
    }
    const nuevo = cuerpo.parte('producto') ?? cuerpo.falta('id_bien', 'Elige el producto o crea uno.');
    const nombre = nuevo.textoObligatorio('nombre', 180, 'Escribe el nombre del producto.');
    const precio = compra.seVende
      ? nuevo.decimalObligatorio('precio', 'Escribe a cuánto se vende.', { positivo: true })
      : nuevo.decimal('precio');
    const categoria = nuevo.texto('categoria', 100);
    await this.registro.exigir(tarea, 'INVENTARIO.BIEN.CREATE', 'crear productos');
    await this.registro.deAUno(tarea, `producto ${nombre}`);
    const [igual] = (await tarea.manager.query(
      `SELECT nombre FROM inventario.bien b WHERE ${comparable('b.nombre')} = ${comparable('$1::text')} AND ${activo('b')} LIMIT 1`,
      [nombre],
    )) as Fila[];
    if (igual)
      throw nuevo.error(
        'nombre',
        `Ya existe ${igual.nombre}. Elígelo de la lista para sumar la compra.`,
        'YA_EXISTE',
        CONFLICT,
      );
    const [creado] = (await tarea.manager.query(
      `WITH n AS (SELECT nextval('inventario.bien_id_bien_seq') AS id)
       INSERT INTO inventario.bien
         (id_bien, sku, nombre, categoria, tipo, controla_inventario_loteable, es_producto_tienda, precio_referencia, costo_referencia, id_usuario_creador)
       SELECT id, 'P-' || lpad(id::text, GREATEST(5, length(id::text)), '0'), $1, $2, 'MERCADERIA', true, $3, $4, $5, $6 FROM n
       RETURNING id_bien, sku, nombre, controla_inventario_loteable, es_producto_tienda, id_cuenta_existencias`,
      [nombre, categoria, compra.seVende, precio, compra.unitario, tarea.actor ?? null],
    )) as Fila[];
    return creado;
  }
}
