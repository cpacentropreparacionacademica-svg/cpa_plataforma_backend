import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { DineroService } from './dinero.service';
import { Cuerpo } from './dominio/cuerpo';
import { centavos } from './dominio/importe';
import { activo, Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

/** Lo que hay de cada producto, y corregirlo contándolo. */
@Injectable()
export class ExistenciasService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
    private readonly dinero: DineroService,
  ) {}

  /**
   * Productos con existencias, para contarlos o sumarles una compra. Lo que se llevaron en un cobro por
   * revisar todavía está en libros pero ya no en el estante: aquí no se cuenta.
   */
  async existenciasActuales() {
    const data = (await this.dataSource.query(
      `SELECT id_bien, nombre, sku AS codigo, trim_scale(COALESCE(cantidad_disponible, 0) - inventario.fn_apartado(id_bien))::text AS existencias,
              trim_scale(inventario.fn_apartado(id_bien))::text AS por_revisar,
              es_producto_tienda AS se_vende
         FROM inventario.v_stock_bien b
        WHERE ${activo('b')} AND (controla_inventario_loteable OR controla_inventario_no_loteable)
        ORDER BY nombre, id_bien LIMIT 5000`,
    )) as Fila[];
    return { success: true, message: 'Existencias.', data };
  }

  /** Se envía lo contado; la diferencia y su costo los calcula el servidor sobre lo que hay en ese instante. */
  async ajustar(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('ajuste-existencias', datos, solicitud, async (tarea, cuerpo) => {
      const idBien = cuerpo.idObligatorio('id_bien', 'Elige el producto.');
      const contadas = cuerpo.entero('contadas', 0, 1_000_000) ?? cuerpo.falta('contadas', 'Escribe cuántas contaste.');
      const segunSistema = cuerpo.decimal('segun_sistema', { decimales: 6 });
      const motivo = cuerpo.textoObligatorio('motivo', 300, 'Escribe por qué no coincide.');
      if (motivo.length < 3)
        throw cuerpo.error(
          'motivo',
          'Explica un poco más por qué no coincide.',
          'DATO_INVALIDO',
          HttpStatus.BAD_REQUEST,
        );
      const producto = await this.bloquearProducto(tarea, cuerpo, idBien);
      const antes = Number(await this.cuantasHay(tarea, idBien));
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
      const sobra = contadas > antes;
      const creados = sobra
        ? await this.entrar(tarea, producto, contadas - antes)
        : await this.sacar(tarea, producto, antes - contadas);
      const documento = await this.documentar(tarea, producto, { antes, contadas, motivo, creados });
      return {
        id_bien: idBien,
        producto: producto.nombre,
        antes,
        ahora: Number(await this.cuantasHay(tarea, idBien)),
        ...documento,
      };
    });
    return { success: true, message: `${data.producto}: ahora hay ${data.ahora}.`, data };
  }

  /** El costo de la diferencia, tal como lo calculó la base, y su asiento. Sin costo no hay asiento. */
  private async documentar(
    tarea: Tarea,
    producto: Fila,
    ajuste: { antes: number; contadas: number; motivo: string; creados: Fila[] },
  ) {
    const { manager, actor } = tarea;
    const sobra = ajuste.contadas > ajuste.antes;
    const fecha = hoyLaPaz();
    const costo = ajuste.creados.reduce((suma, { costo_total }) => suma + centavos(costo_total), 0);
    const existencias = { cuenta: await this.cuentaExistencias(tarea, producto) };
    const numero = await this.dinero.numero(manager, 'AJ', fecha);
    if (!costo) await this.dinero.exigirMesAbierto(manager, fecha);
    const contra = {
      cuenta: await this.dinero.cuenta(
        manager,
        sobra ? 'INGRESO_DIFERENCIA_EXISTENCIAS' : 'GASTO_DIFERENCIA_EXISTENCIAS',
      ),
    };
    const asiento = costo
      ? await this.dinero.contabilizar(tarea, {
          tipo: 'BIEN',
          subTipo: 'AJUSTE_EXISTENCIAS',
          fecha,
          glosa: `Corrección ${numero}: ${producto.nombre}, ${sobra ? 'sobran' : 'faltan'} ${Math.abs(ajuste.contadas - ajuste.antes)}. ${ajuste.motivo}`,
          lineas: sobra
            ? [
                { ...existencias, debe: costo },
                { ...contra, haber: costo },
              ]
            : [
                { ...contra, debe: costo },
                { ...existencias, haber: costo },
              ],
          referencias: { id_bien: producto.id_bien },
        })
      : null;
    const [{ id_ajuste }] = (await manager.query(
      `INSERT INTO contabilidad.ajuste_existencias
         (numero, fecha, id_bien, antes, contadas, importe, motivo, id_transaccion, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id_ajuste`,
      [
        numero,
        fecha,
        producto.id_bien,
        ajuste.antes,
        ajuste.contadas,
        (sobra ? costo : -costo) / 100,
        ajuste.motivo,
        asiento,
        actor ?? null,
      ],
    )) as Fila[];
    await manager.query(
      `UPDATE inventario.movimiento_detalle SET id_transaccion = $2, id_ajuste = $3 WHERE id_movimiento = ANY ($1::bigint[])`,
      [ajuste.creados.map(({ id_movimiento }) => id_movimiento), asiento, id_ajuste],
    );
    return { id_ajuste: String(id_ajuste), numero, importe: costo / 100, id_transaccion: asiento };
  }

  /** La misma cuenta de donde sale el costo de la venta: la del producto o, si no tiene, la general. */
  async cuentaExistencias({ manager }: Tarea, producto: Fila): Promise<number> {
    const propia = Number(producto.id_cuenta_existencias);
    return propia || this.dinero.cuenta(manager, 'EXISTENCIAS_PRODUCTO_TIENDA');
  }

  /** Lo que sobra entra al último lote; sin lotes, al producto. */
  private async entrar({ manager, actor }: Tarea, producto: Fila, cantidad: number): Promise<Fila[]> {
    return (await manager.query(
      `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, id_usuario_creador)
       VALUES ($1, (SELECT l.id_lote FROM inventario.bien_lote l WHERE l.id_bien = $1 AND ${activo('l')}
                     ORDER BY l.fecha_compra DESC, l.id_lote DESC LIMIT 1), $2, 'ENTRADA', $3) RETURNING id_movimiento, costo_total`,
      [producto.id_bien, cantidad, actor ?? null],
    )) as Fila[];
  }

  /** Lo que falta sale primero de lo que antes vence y antes se compró. */
  private async sacar({ manager, actor }: Tarea, producto: Fila, cantidad: number): Promise<Fila[]> {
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
    const creados: Fila[] = [];
    for (const [lote, sale] of salidas) {
      const [creado] = (await manager.query(
        `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, id_usuario_creador)
         VALUES ($1, $2, $3, 'SALIDA', $4) RETURNING id_movimiento, costo_total`,
        [producto.id_bien, lote, sale, actor ?? null],
      )) as Fila[];
      creados.push(creado);
    }
    return creados;
  }

  async cuantasHay({ manager }: Tarea, idBien: unknown): Promise<string> {
    const [fila] = (await manager.query(
      `SELECT trim_scale(COALESCE(cantidad_disponible, 0) - inventario.fn_apartado(id_bien))::text AS hay FROM inventario.v_stock_bien WHERE id_bien = $1`,
      [idBien],
    )) as Fila[];
    return String(fila?.hay ?? 0);
  }

  async bloquearProducto({ manager }: Tarea, cuerpo: Cuerpo, idBien: string): Promise<Fila> {
    const [producto] = (await manager.query(
      `SELECT id_bien, sku, nombre, controla_inventario_loteable, es_producto_tienda, id_cuenta_existencias FROM inventario.bien b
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
}
