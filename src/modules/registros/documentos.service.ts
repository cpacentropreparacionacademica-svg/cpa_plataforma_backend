import { HttpStatus, Injectable, OnModuleInit } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';
import { Anulado, AnulacionService, GanchoAnulacion } from '../contabilidad/asiento/anulacion.service';
import { DineroService } from './dinero.service';
import { DOCUMENTOS, DOCUMENTOS_SQL, TipoDocumento, TIPOS_DOCUMENTO } from './dominio/documento';
import { Fila, RegistroService } from './registro.service';

const { CONFLICT, NOT_FOUND } = HttpStatus;
interface Documento {
  tipo: TipoDocumento;
  id: string;
}

/**
 * Compras, pagos, correcciones, deudas y cuotas ya registradas.
 *
 * Anular deshace todo junto: asiento, existencias, deuda y caja. Da igual por dónde se pida:
 * revertir el asiento de una compra desde contabilidad también anula la compra.
 */
@Injectable()
export class DocumentosService implements OnModuleInit, GanchoAnulacion {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
    private readonly dinero: DineroService,
    private readonly anulaciones: AnulacionService,
  ) {}

  onModuleInit(): void {
    this.anulaciones.alAnular(this);
  }

  async listar(query: Fila) {
    const { limit, offset } = leerPaginacion(query);
    const tipo = TIPOS_DOCUMENTO.find((valor) => valor === query.tipo) ?? null;
    const texto = typeof query.buscar === 'string' ? query.buscar.trim().slice(0, 80) : '';
    const desde = `FROM (${DOCUMENTOS_SQL}) d LEFT JOIN persona.persona u ON u.id_persona = d.id_usuario_creador
      WHERE ($1::text IS NULL OR d.tipo = $1)
        AND ($2 = '' OR strpos(lower(concat_ws(' ', d.numero, d.detalle, d.titular)), lower($2)) > 0)`;
    const [[{ total }], filas] = (await Promise.all([
      this.dataSource.query(`SELECT count(*)::int AS total ${desde}`, [tipo, texto]),
      this.dataSource.query(
        `SELECT d.*, NULLIF(concat_ws(' ', u.nombres, u.apellidos), '') AS autor,
                (SELECT numero FROM contabilidad.asiento_numero n WHERE n.id_transaccion = d.id_transaccion) AS numero_asiento,
                (SELECT numero FROM contabilidad.asiento_numero n WHERE n.id_transaccion = d.id_transaccion_anulacion) AS numero_asiento_anulacion ${desde}
          ORDER BY d.fecha DESC, d.fecha_registro DESC NULLS LAST, d.id DESC LIMIT ${limit} OFFSET ${offset}`,
        [tipo, texto],
      ),
    ])) as [Fila[], Fila[]];
    const data = filas.map(({ id_usuario_creador: _autor, ...fila }) => ({
      ...fila,
      importe: Number(fila.importe),
      por_pagar: Number(fila.por_pagar),
    }));
    return { success: true, message: 'Compras y pagos.', data, total, limit, offset };
  }

  async anular(tipo: string, id: string, datos: unknown, solicitud: SolicitudIdempotente) {
    const contenido = { ...(datos as Fila), tipo, id };
    const data = await this.registro.ejecutar(
      'documento.anular',
      contenido,
      solicitud,
      async ({ manager, actor }, cuerpo) => {
        const documento = { tipo: this.tipo(tipo), id: cuerpo.idObligatorio('id', 'Elige qué anular.') };
        const motivo = cuerpo.textoObligatorio('motivo', 200, 'Escribe por qué se anula.');
        if (motivo.length < 3)
          throw cuerpo.error(
            'motivo',
            'Explica un poco más por qué se anula.',
            'DATO_INVALIDO',
            HttpStatus.BAD_REQUEST,
          );
        const { tabla, llave, fecha: cuando } = DOCUMENTOS[documento.tipo];
        const [fila] = (await manager.query(
          `SELECT numero, id_transaccion, ${cuando}::text AS fecha FROM ${tabla} WHERE ${llave} = $1`,
          [documento.id],
        )) as Fila[];
        if (!fila?.numero) throw noEncontrado();
        const fecha = cuerpo.fechaDeDocumento('fecha', hoyLaPaz()) ?? hoyLaPaz();
        if (fecha < String(fila.fecha))
          throw cuerpo.error(
            'fecha',
            'No se puede anular antes del día del documento.',
            'FECHA_INVALIDA',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        if (fila.id_transaccion) {
          await this.anulaciones.revertirEn(
            manager,
            String(fila.id_transaccion),
            { motivo, fecha_transaccion: cuerpo.fecha('fecha') ?? undefined },
            actor ?? '0',
          );
        } else {
          await this.dinero.exigirMesAbierto(manager, fecha);
          await this.preparar(manager, documento);
          await this.deshacer(manager, documento, { idReversion: null, fecha, motivo, idPersona: actor ?? null });
        }
        return { tipo: documento.tipo, id: documento.id, numero: fila.numero };
      },
    );
    return { success: true, message: `${DOCUMENTOS[data.tipo].nombre} ${String(data.numero)} se anuló.`, data };
  }

  async antes(manager: EntityManager, idTransaccion: string): Promise<void> {
    const documento = await this.deAsiento(manager, idTransaccion);
    if (!documento) return;
    // El turno de la agenda va antes que la mercadería, como al vender y al anular una venta.
    await manager.query('SELECT servicios_educativos.fn_agenda_turno()');
    await this.preparar(manager, documento);
  }

  async despues(manager: EntityManager, idTransaccion: string, anulado: Anulado): Promise<void> {
    const documento = await this.deAsiento(manager, idTransaccion);
    if (documento)
      await this.deshacer(manager, documento, {
        ...anulado,
        idPersona: Number(anulado.idPersona) > 0 ? anulado.idPersona : null,
      });
  }

  /** Bloquea en el mismo orden que quien registra (producto, proveedor o deuda, documento) y comprueba que se pueda. */
  private async preparar(manager: EntityManager, { tipo, id }: Documento): Promise<void> {
    const { tabla, llave } = DOCUMENTOS[tipo];
    const [previo] = (await manager.query(`SELECT to_jsonb(d) AS fila FROM ${tabla} d WHERE ${llave} = $1`, [
      id,
    ])) as Array<{ fila: Fila }>;
    if (!previo) throw noEncontrado();
    const { fila } = previo;
    const idDeuda = tipo === 'REVISION' && fila.origen === 'DEUDA' ? fila.id_origen : fila.id_deuda;
    if (fila.id_bien)
      await manager.query('SELECT 1 FROM inventario.bien WHERE id_bien = $1 FOR NO KEY UPDATE', [fila.id_bien]);
    if (fila.id_proveedor && tipo !== 'DEUDA')
      await manager.query('SELECT 1 FROM persona.proveedor WHERE id_proveedor = $1 FOR NO KEY UPDATE', [
        fila.id_proveedor,
      ]);
    if (idDeuda) await manager.query('SELECT 1 FROM deuda.deuda WHERE id_deuda = $1 FOR NO KEY UPDATE', [idDeuda]);
    const [{ estado }] = (await manager.query(`SELECT estado FROM ${tabla} WHERE ${llave} = $1 FOR NO KEY UPDATE`, [
      id,
    ])) as Fila[];
    if (estado === 'ANULADO') throw conflicto('Ya estaba anulado.', 'DOCUMENTO_CONTABILIZADO');
    if (tipo === 'COMPRA') await this.compraSinUsar(manager, id);
    if (tipo === 'AJUSTE') await this.ajusteSinUsar(manager, id);
    if (idDeuda && tipo !== 'CUOTA') await this.deudaSinCuotas(manager, String(idDeuda));
  }

  private async compraSinUsar(manager: EntityManager, id: string): Promise<void> {
    const pagos = (await manager.query(
      `SELECT p.numero FROM contabilidad.pago_proveedor_compra a JOIN contabilidad.pago_proveedor p USING (id_pago_proveedor)
        WHERE a.id_compra = $1 AND p.estado = 'VIGENTE' ORDER BY 1`,
      [id],
    )) as Fila[];
    if (pagos.length)
      throw conflicto(
        `Ya se pagó parte de esta compra con ${lista(pagos)}. Anula primero ese pago y después la compra.`,
        'COMPRA_CON_PAGOS',
      );
    const [{ usada }] = (await manager.query(
      `SELECT c.id_bien IS NOT NULL
              AND inventario.fn_entrada_usada(c.id_bien, c.id_lote, c.id_movimiento, c.fecha_registro) AS usada
         FROM contabilidad.compra c WHERE c.id_compra = $1`,
      [id],
    )) as Fila[];
    if (usada) throw yaSeUso('Después de esta compra');
  }

  private async ajusteSinUsar(manager: EntityManager, id: string): Promise<void> {
    const usadas = (await manager.query(
      `SELECT 1 FROM inventario.movimiento_detalle m
        WHERE m.id_ajuste = $1 AND m.tipo_movimiento = 'ENTRADA' AND m.id_movimiento_origen IS NULL
          AND inventario.fn_entrada_usada(m.id_bien, m.id_lote, m.id_movimiento, m.fecha_registro)`,
      [id],
    )) as unknown[];
    if (usadas.length) throw yaSeUso('Después de esta corrección');
  }

  private async deudaSinCuotas(manager: EntityManager, id: string): Promise<void> {
    const cuotas = (await manager.query(
      `SELECT COALESCE(p.numero, r.numero) AS numero FROM deuda.pago p
         LEFT JOIN contabilidad.regularizacion r ON r.origen = 'CUOTA' AND r.id_origen = p.id_pago AND r.estado = 'VIGENTE'
        WHERE p.id_deuda = $1 AND p.estado = 'VIGENTE' AND (p.id_transaccion IS NOT NULL OR r.id_regularizacion IS NOT NULL) ORDER BY 1`,
      [id],
    )) as Fila[];
    if (cuotas.length)
      throw conflicto(
        `Esta deuda ya tiene cuotas pagadas (${lista(cuotas)}). Anula primero esas cuotas, desde la última.`,
        'DEUDA_CON_CUOTAS',
      );
  }

  private async deshacer(
    manager: EntityManager,
    { tipo, id }: Documento,
    anulado: { idReversion: string | null; fecha: string; motivo: string; idPersona: string | null },
  ): Promise<void> {
    const { tabla, llave } = DOCUMENTOS[tipo];
    const salida = tipo === 'COMPRA' ? await this.sacarCompra(manager, id, anulado) : null;
    if (tipo === 'AJUSTE') await this.devolverAjuste(manager, id, anulado);
    await manager.query(
      `UPDATE ${tabla} SET estado = 'ANULADO', id_transaccion_anulacion = $2, motivo_anulacion = $3, anulado_en = now(), anulado_por = $4
              ${salida ? ', id_movimiento_anulacion = $5' : ''} WHERE ${llave} = $1`,
      [id, anulado.idReversion, anulado.motivo, anulado.idPersona, ...(salida ? [salida] : [])],
    );
    if (tipo === 'REVISION')
      await manager.query(
        `UPDATE deuda.deuda SET motivo = NULL, id_cuenta_pasivo = NULL, id_cuenta_amortizacion = NULL
          WHERE motivo = 'REGULARIZADA'
            AND id_deuda = (SELECT id_origen FROM contabilidad.regularizacion WHERE id_regularizacion = $1 AND origen = 'DEUDA')`,
        [id],
      );
  }

  /** Lo comprado sale al mismo costo con el que entró. El lote vacío deja de ofrecerse. */
  private async sacarCompra(
    manager: EntityManager,
    id: string,
    { idReversion, fecha, idPersona }: { idReversion: string | null; fecha: string; idPersona: string | null },
  ): Promise<unknown> {
    const [salida] = (await manager.query(
      `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, costo_unitario, costo_total,
         id_transaccion, id_movimiento_origen, fecha_movimiento, id_usuario_creador)
       SELECT c.id_bien, c.id_lote, c.cantidad, 'SALIDA', round(v.valor / c.cantidad, 6), v.valor,
              CASE WHEN v.valor > 0 THEN $2::bigint END, c.id_movimiento, ${MOMENTO}, $4
         FROM contabilidad.compra c
         CROSS JOIN LATERAL (SELECT CASE WHEN c.destino = 'VENTA' THEN c.total ELSE 0 END AS valor) v
        WHERE c.id_compra = $1 AND c.id_bien IS NOT NULL RETURNING id_movimiento, id_bien, id_lote`,
      [id, idReversion, fecha, idPersona],
    )) as Fila[];
    if (salida?.id_lote)
      await manager.query(
        `UPDATE inventario.bien_lote SET estado_registro = 'Inactivo', id_usuario_modificacion = $3
          WHERE id_lote = $2 AND inventario.fn_saldo_existencias($1, $2) = 0`,
        [salida.id_bien, salida.id_lote, idPersona],
      );
    return salida?.id_movimiento ?? null;
  }

  /** Lo que `devolverInventario` no devolvió: las entradas, y las salidas que no tenían costo. */
  private async devolverAjuste(
    manager: EntityManager,
    id: string,
    { idReversion, fecha, idPersona }: { idReversion: string | null; fecha: string; idPersona: string | null },
  ): Promise<void> {
    await manager.query(
      `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, costo_unitario, costo_total,
         id_transaccion, id_movimiento_origen, id_ajuste, fecha_movimiento, id_usuario_creador)
       SELECT m.id_bien, m.id_lote, m.cantidad, CASE m.tipo_movimiento WHEN 'ENTRADA' THEN 'SALIDA' ELSE 'ENTRADA' END,
              m.costo_unitario, m.costo_total, $2::bigint, m.id_movimiento, m.id_ajuste, ${MOMENTO}, $4
         FROM inventario.movimiento_detalle m
        WHERE m.id_ajuste = $1 AND m.id_movimiento_origen IS NULL
          AND NOT EXISTS (SELECT 1 FROM inventario.movimiento_detalle d WHERE d.id_movimiento_origen = m.id_movimiento)
        ORDER BY m.id_movimiento`,
      [id, idReversion, fecha, idPersona],
    );
  }

  private async deAsiento(manager: EntityManager, idTransaccion: string): Promise<Documento | undefined> {
    const partes = TIPOS_DOCUMENTO.map(
      (tipo) =>
        `SELECT '${tipo}' AS tipo, ${DOCUMENTOS[tipo].llave}::text AS id FROM ${DOCUMENTOS[tipo].tabla} WHERE id_transaccion = $1`,
    );
    return ((await manager.query(partes.join(' UNION ALL '), [idTransaccion])) as Documento[])[0];
  }

  private tipo(valor: string): TipoDocumento {
    const tipo = TIPOS_DOCUMENTO.find((opcion) => opcion === valor.toUpperCase().replaceAll('-', '_'));
    if (tipo) return tipo;
    throw noEncontrado();
  }
}

const MOMENTO = `CASE WHEN $3::date = (now() AT TIME ZONE 'America/La_Paz')::date THEN now()
                   ELSE $3::date::timestamp AT TIME ZONE 'America/La_Paz' END`;
const lista = (filas: Fila[]) => filas.map(({ numero }) => numero).join(', ');
const conflicto = (mensaje: string, code: string) => new ErrorNegocio(CONFLICT, mensaje, { code });
const noEncontrado = () => new ErrorNegocio(NOT_FOUND, 'No se encontró ese documento.', { code: 'NO_ENCONTRADO' });
const yaSeUso = (cuando: string) =>
  conflicto(
    `${cuando} hubo ventas o salidas que usaron su costo, y ya no se puede anular. ` +
      'Si la cantidad está mal, cuenta el producto en «Corregir existencias». Si el costo o el pago están mal, pide al contador un asiento de corrección.',
    'EXISTENCIAS_USADAS',
  );
