import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { Cuerpo } from './dominio/cuerpo';
import { activo, comparable, Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

/** Lo que entra a la tienda, el conteo de lo que hay y a quién se le compra. */
@Injectable()
export class ComprasService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
  ) {}

  /** Productos con existencias, para contarlos o sumarles una compra. */
  async existenciasActuales() {
    const data = (await this.dataSource.query(
      `SELECT id_bien, nombre, sku AS codigo, trim_scale(COALESCE(cantidad_disponible, 0))::text AS existencias
         FROM inventario.v_stock_bien b
        WHERE ${activo('b')} AND (controla_inventario_loteable OR controla_inventario_no_loteable)
        ORDER BY nombre, id_bien LIMIT 5000`,
    )) as Fila[];
    return { success: true, message: 'Existencias.', data };
  }

  async registrarProveedor(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('proveedor', datos, solicitud, (tarea, cuerpo) =>
      this.nuevoProveedor(tarea, cuerpo),
    );
    return { success: true, message: `${data.nombre} quedó registrado.`, data };
  }

  /** Compra de un producto que ya existe o de uno nuevo. Suma existencias; no registra el gasto. */
  async registrarCompra(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('compra', datos, solicitud, async (tarea, cuerpo) => {
      const cantidad =
        cuerpo.entero('cantidad', 1, 1_000_000) ?? cuerpo.falta('cantidad', 'Escribe cuántas unidades llegaron.');
      const total = cuerpo.decimalObligatorio('costo_total', 'Escribe cuánto costó todo.');
      const fecha = cuerpo.fechaDeDocumento('fecha_compra', hoyLaPaz()) ?? hoyLaPaz();
      const vence = cuerpo.fecha('fecha_vencimiento');
      if (vence && vence < fecha)
        throw cuerpo.error(
          'fecha_vencimiento',
          'Vence antes de la compra. Revisa la fecha.',
          'FECHA_INVALIDA',
          UNPROCESSABLE_ENTITY,
        );

      const { manager, actor } = tarea;
      const nuevo = cuerpo.parte('proveedor');
      const proveedor = nuevo ? (await this.nuevoProveedor(tarea, nuevo)).id_proveedor : cuerpo.id('id_proveedor');
      if (proveedor && !nuevo) await this.exigirProveedor(tarea, cuerpo, proveedor);
      const producto = await this.producto(tarea, cuerpo, { total, cantidad });
      if (!cuerpo.si('es_otra'))
        await this.exigirSinRepetir(tarea, cuerpo, [producto.id_bien, fecha, proveedor, cantidad, total]);
      if (producto.controla_inventario_loteable) {
        await manager.query(
          `INSERT INTO inventario.bien_lote
             (id_bien, lote_codigo, fecha_compra, id_proveedor_compra, cantidad_compra, costo_compra_unitario, fecha_vencimiento, id_usuario_creador)
           SELECT $1, to_char($2::date, 'YYYYMMDD') || '-' || (COALESCE(max(substring(lote_codigo from '^\\d{8}-(\\d{1,6})$')::int), 0) + 1),
                  $2, $3, $4, round($5::numeric / $4::int, 4), $6, $7
             FROM inventario.bien_lote WHERE id_bien = $1 AND lote_codigo LIKE to_char($2::date, 'YYYYMMDD') || '-%'`,
          [producto.id_bien, fecha, proveedor, cantidad, total, vence, actor ?? null],
        );
      } else {
        await this.registro.exigir(tarea, 'INVENTARIO.MOVIMIENTO_DETALLE.CREATE', 'mover existencias');
        await manager.query(
          `INSERT INTO inventario.movimiento_detalle (id_bien, cantidad, tipo_movimiento, costo_unitario, fecha_movimiento, id_usuario_creador)
           VALUES ($1, $2::numeric, 'ENTRADA', round($3::numeric / $2::numeric, 4), $4::date::timestamp AT TIME ZONE 'America/La_Paz', $5)`,
          [producto.id_bien, cantidad, total, fecha, actor ?? null],
        );
      }
      return {
        id_bien: String(producto.id_bien),
        producto: producto.nombre,
        codigo: producto.sku,
        cantidad,
        existencias: await this.existencias(tarea, producto.id_bien),
      };
    });
    return { success: true, message: `Entraron ${data.cantidad} de ${data.producto}.`, data };
  }

  /** Dos personas anotando la misma boleta: la segunda lo ve y decide. El producto ya está bloqueado. */
  private async exigirSinRepetir({ manager }: Tarea, cuerpo: Cuerpo, compra: unknown[]): Promise<void> {
    const iguales = (await manager.query(
      `SELECT 1 FROM inventario.bien_lote l
        WHERE l.id_bien = $1 AND l.fecha_compra = $2 AND l.id_proveedor_compra IS NOT DISTINCT FROM $3::int
          AND l.cantidad_compra = $4 AND l.costo_compra_unitario = round($5::numeric / $4::int, 4) AND ${activo('l')}
        UNION ALL
       SELECT 1 FROM inventario.movimiento_detalle m
        WHERE m.id_bien = $1 AND m.id_lote IS NULL AND m.tipo_movimiento = 'ENTRADA' AND m.cantidad = $4
          AND (m.fecha_movimiento AT TIME ZONE 'America/La_Paz')::date = $2
          AND m.costo_unitario = round($5::numeric / $4::int, 4)
        LIMIT 1`,
      compra,
    )) as unknown[];
    if (!iguales.length) return;
    throw cuerpo.error(
      'es_otra',
      'Ya está registrada una compra igual: el mismo producto, día, cantidad y costo. Confirma solo si llegó otra vez.',
      'YA_EXISTE',
      CONFLICT,
    );
  }

  /** Se envía lo contado; la diferencia la calcula el servidor sobre lo que hay en ese instante. */
  async ajustarExistencias(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('ajuste-existencias', datos, solicitud, async (tarea, cuerpo) => {
      const idBien = cuerpo.idObligatorio('id_bien', 'Elige el producto.');
      const contadas = cuerpo.entero('contadas', 0, 1_000_000) ?? cuerpo.falta('contadas', 'Escribe cuántas contaste.');
      const segunSistema = cuerpo.decimal('segun_sistema', { decimales: 6 });
      const producto = await this.bloquearProducto(tarea, cuerpo, idBien);
      const antes = Number(await this.existencias(tarea, idBien));
      if (segunSistema !== null && Number(segunSistema) !== antes) {
        throw cuerpo.error(
          'contadas',
          `Mientras contabas, las existencias cambiaron a ${antes}. Revisa y vuelve a guardar.`,
          'EXISTENCIAS_CAMBIARON',
          CONFLICT,
        );
      }
      if (contadas === antes) {
        throw cuerpo.error(
          'contadas',
          'Es la misma cantidad que tiene el sistema: no hay nada que corregir.',
          'SIN_CAMBIOS',
          UNPROCESSABLE_ENTITY,
        );
      }
      if (contadas > antes) await this.entrar(tarea, producto, contadas - antes);
      else await this.sacar(tarea, producto, antes - contadas);
      return {
        id_bien: idBien,
        producto: producto.nombre,
        antes,
        ahora: Number(await this.existencias(tarea, idBien)),
      };
    });
    return { success: true, message: `${data.producto}: ahora hay ${data.ahora}.`, data };
  }

  /** Lo que sobra entra al último lote; sin lotes, al producto. */
  private async entrar({ manager, actor }: Tarea, producto: Fila, cantidad: number): Promise<void> {
    await manager.query(
      `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, id_usuario_creador)
       VALUES ($1, (SELECT l.id_lote FROM inventario.bien_lote l WHERE l.id_bien = $1 AND ${activo('l')}
                     ORDER BY l.fecha_compra DESC, l.id_lote DESC LIMIT 1), $2, 'ENTRADA', $3)`,
      [producto.id_bien, cantidad, actor ?? null],
    );
  }

  /** Lo que falta sale primero de lo que antes vence y antes se compró. */
  private async sacar({ manager, actor }: Tarea, producto: Fila, cantidad: number): Promise<void> {
    const lotes = (await manager.query(
      `SELECT id_lote, cantidad_disponible FROM inventario.v_stock_bien_lote
        WHERE id_bien = $1 AND cantidad_disponible > 0 ORDER BY fecha_vencimiento NULLS LAST, fecha_compra, id_lote`,
      [producto.id_bien],
    )) as Fila[];
    let falta = cantidad;
    const salidas: Array<[lote: unknown, cantidad: number]> = [];
    for (const lote of lotes) {
      const sale = Math.min(falta, Number(lote.cantidad_disponible));
      if (sale > 0) salidas.push([lote.id_lote, sale]);
      falta -= sale;
    }
    if (falta > 0) salidas.push([null, falta]);
    for (const [lote, sale] of salidas) {
      await manager.query(
        `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, id_usuario_creador)
         VALUES ($1, $2, $3, 'SALIDA', $4)`,
        [producto.id_bien, lote, sale, actor ?? null],
      );
    }
  }

  private async existencias({ manager }: Tarea, idBien: unknown): Promise<string> {
    const [fila] = (await manager.query(
      `SELECT trim_scale(COALESCE(cantidad_disponible, 0))::text AS hay FROM inventario.v_stock_bien WHERE id_bien = $1`,
      [idBien],
    )) as Fila[];
    return String(fila?.hay ?? 0);
  }

  private async bloquearProducto({ manager }: Tarea, cuerpo: Cuerpo, idBien: string): Promise<Fila> {
    const [producto] = (await manager.query(
      `SELECT id_bien, sku, nombre, controla_inventario_loteable FROM inventario.bien b
        WHERE id_bien = $1 AND ${activo('b')} AND (controla_inventario_loteable OR controla_inventario_no_loteable)
          FOR NO KEY UPDATE`,
      [idBien],
    )) as Fila[];
    if (producto) return producto;
    throw cuerpo.error(
      'id_bien',
      'El producto elegido ya no está disponible o no lleva existencias.',
      'REFERENCIA_INEXISTENTE',
      UNPROCESSABLE_ENTITY,
    );
  }

  private async producto(tarea: Tarea, cuerpo: Cuerpo, compra: { total: string; cantidad: number }): Promise<Fila> {
    const elegido = cuerpo.id('id_bien');
    if (elegido) return this.bloquearProducto(tarea, cuerpo, elegido);
    const nuevo = cuerpo.parte('producto') ?? cuerpo.falta('id_bien', 'Elige el producto o crea uno.');
    const nombre = nuevo.textoObligatorio('nombre', 180, 'Escribe el nombre del producto.');
    const enTienda = nuevo.si('se_vende');
    const precio = enTienda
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
       SELECT id, 'P-' || lpad(id::text, GREATEST(5, length(id::text)), '0'), $1, $2, 'MERCADERIA', true, $3, $4, round($5::numeric / $6::int, 4), $7 FROM n
       RETURNING id_bien, sku, nombre, controla_inventario_loteable`,
      [nombre, categoria, enTienda, precio, compra.total, compra.cantidad, tarea.actor ?? null],
    )) as Fila[];
    return creado;
  }

  private async nuevoProveedor(tarea: Tarea, cuerpo: Cuerpo) {
    const nombre = cuerpo.textoObligatorio('nombre', 180, 'Escribe el nombre.');
    const [telefono, categoria] = [cuerpo.texto('telefono', 100), cuerpo.texto('categoria', 100)];
    await this.registro.exigir(tarea, 'PERSONAS.PROVEEDOR.CREATE', 'registrar proveedores');
    await this.registro.deAUno(tarea, `proveedor ${nombre}`);
    const [igual] = (await tarea.manager.query(
      `SELECT nombre_proveedor FROM persona.proveedor p WHERE ${comparable('p.nombre_proveedor')} = ${comparable('$1::text')} AND ${activo('p')} LIMIT 1`,
      [nombre],
    )) as Fila[];
    if (igual) throw cuerpo.error('nombre', `Ya está registrado: ${igual.nombre_proveedor}.`, 'YA_EXISTE', CONFLICT);
    const [fila] = (await tarea.manager.query(
      `INSERT INTO persona.proveedor (nombre_proveedor, telefono, categoria, id_usuario_creador) VALUES ($1, $2, $3, $4) RETURNING id_proveedor`,
      [nombre, telefono, categoria, tarea.actor ?? null],
    )) as Fila[];
    return { id_proveedor: String(fila.id_proveedor), nombre };
  }

  private async exigirProveedor({ manager }: Tarea, cuerpo: Cuerpo, id: string): Promise<void> {
    const filas = (await manager.query(`SELECT 1 FROM persona.proveedor p WHERE id_proveedor = $1 AND ${activo('p')}`, [
      id,
    ])) as unknown[];
    if (!filas.length)
      throw cuerpo.error(
        'id_proveedor',
        'El proveedor elegido ya no está disponible.',
        'REFERENCIA_INEXISTENTE',
        UNPROCESSABLE_ENTITY,
      );
  }
}
