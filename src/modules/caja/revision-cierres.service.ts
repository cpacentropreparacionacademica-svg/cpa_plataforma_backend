import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../common/idempotencia/idempotencia.service';
import { exigirFecha } from '../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';
import { COLUMNAS_CIERRE_DE_TODOS, DESDE_CIERRE, REQUIERE_REVISION, seleccionar } from './cierre-caja.consulta';
import { RevisarCierreDto } from './dto/cierre-caja.dto';

type Fila = Record<string, unknown>;

const FILTROS: Record<string, { sql: string; valido: RegExp }> = {
  desde: { sql: 'c.fecha >= $?::date', valido: /./ },
  hasta: { sql: 'c.fecha <= $?::date', valido: /./ },
  id_cajero: { sql: 'c.id_cajero = $?::bigint', valido: /^\d{1,18}$/ },
  id_tienda: { sql: 'c.id_tienda = $?::bigint', valido: /^\d{1,18}$/ },
  estado: { sql: 'c.estado = $?', valido: /^(CERRADO|REVISADO|REABIERTO)$/ },
  con_diferencia: { sql: '(c.diferencia <> 0) = $?::boolean', valido: /^(true|false)$/ },
  requiere_revision: { sql: `${REQUIERE_REVISION} = $?::boolean`, valido: /^(true|false)$/ },
};
const COLUMNAS = seleccionar(COLUMNAS_CIERRE_DE_TODOS);
const ESTADO_ACTUAL = `c.estado, c.id_cajero, c.id_tienda, c.fecha::text AS fecha`;

/** Los cierres de todas las cajas, para quien los controla. */
@Injectable()
export class RevisionCierresService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
  ) {}

  async listar(query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const valores: unknown[] = [];
    const partes = ['true'];
    for (const [nombre, valor] of Object.entries(query)) {
      if (['page', 'limit', 'offset'].includes(nombre) || valor === '') continue;
      const filtro = Object.prototype.hasOwnProperty.call(FILTROS, nombre) ? FILTROS[nombre] : undefined;
      if (!filtro || typeof valor !== 'string' || !filtro.valido.test(valor)) {
        throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El filtro ${nombre.slice(0, 40)} no es válido.`, {
          code: 'PARAMETRO_INVALIDO',
          field: nombre.slice(0, 40),
        });
      }
      valores.push(nombre === 'desde' || nombre === 'hasta' ? exigirFecha(valor, nombre) : valor);
      partes.push(filtro.sql.replace('$?', `$${valores.length}`));
    }
    const where = partes.join(' AND ');
    const [[{ total }], data] = (await Promise.all([
      this.dataSource.query(`SELECT COUNT(*)::int AS total FROM ${DESDE_CIERRE} WHERE ${where}`, valores),
      this.dataSource.query(
        `SELECT ${COLUMNAS} FROM ${DESDE_CIERRE} WHERE ${where}
          ORDER BY c.fecha DESC, c.id_cierre DESC LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Array<{ total: number }>, Fila[]];
    return { success: true, message: 'Cierres de caja.', data, total, limit, offset };
  }

  /** El cierre con cada venta y anulación de esa caja, y cuáles llegaron después. */
  async obtener(id: string, db: Pick<EntityManager, 'query'> = this.dataSource): Promise<Fila> {
    const [cierre] = /^[1-9]\d{0,17}$/.test(id)
      ? ((await db.query(`SELECT ${COLUMNAS} FROM ${DESDE_CIERRE} WHERE c.id_cierre = $1`, [id])) as Fila[])
      : [];
    if (!cierre) throw noEncontrado();
    const movimientos: unknown = await db.query(
      `SELECT d.id_transaccion AS id_movimiento, d.tipo, m.id_venta, m.glosa AS detalle, d.efectivo, d.qr,
              to_char(m.fecha_registro, 'YYYY-MM-DD"T"HH24:MI:SS') AS registrado, false AS posterior_al_cierre
         FROM contabilidad.cierre_caja_movimiento d
         LEFT JOIN contabilidad.v_movimiento_caja m ON m.id = d.id_transaccion
        WHERE d.id_cierre = $1
       UNION ALL
       SELECT m.id, m.tipo, m.id_venta, m.glosa, m.efectivo::numeric(14,2), m.qr::numeric(14,2),
              to_char(m.fecha_registro, 'YYYY-MM-DD"T"HH24:MI:SS'), true
         FROM contabilidad.v_movimiento_caja m
        WHERE m.cajero = $2 AND m.id_tienda = $3 AND m.fecha = $4::date AND m.id_cierre = $1 AND m.posterior
        ORDER BY registrado, id_movimiento`,
      [id, cierre.id_cajero, cierre.id_tienda, cierre.fecha],
    );
    return { ...cierre, movimientos };
  }

  /** También sirve para volver a revisar uno al que le aparecieron movimientos posteriores. */
  async revisar(id: string, dto: RevisarCierreDto, actor: string, solicitud?: SolicitudIdempotente) {
    const data = await this.idempotencia.ejecutar('caja.revisar', solicitud, { id, ...dto }, async (manager) => {
      await this.bloquear(manager, id, actor);
      const { posteriores, requiere_revision } = await this.obtener(id, manager);
      if (!requiere_revision) {
        throw new ErrorNegocio(HttpStatus.CONFLICT, 'Este cierre ya está revisado y nada cambió desde entonces.', {
          code: 'CIERRE_YA_REVISADO',
        });
      }
      if (dto.posteriores !== undefined && dto.posteriores !== posteriores) {
        throw new ErrorNegocio(
          HttpStatus.CONFLICT,
          'Aparecieron movimientos posteriores mientras revisabas. Vuelve a abrir el cierre.',
          { code: 'CIERRE_CAMBIO', field: 'posteriores' },
        );
      }
      await manager.query(
        `UPDATE contabilidad.cierre_caja SET estado = 'REVISADO', revisado_en = clock_timestamp(), revisado_por = $2,
                nota_revision = $3, posteriores_revisados = $4 WHERE id_cierre = $1`,
        [id, actor, dto.nota || null, posteriores],
      );
      return this.obtener(id, manager);
    });
    return { success: true, message: `Cierre ${String(data.numero)} revisado.`, data };
  }

  /** El cierre queda como estaba y el cajero vuelve a contar: nace otro documento. */
  async reabrir(id: string, motivo: string, actor: string, solicitud?: SolicitudIdempotente) {
    const data = await this.idempotencia.ejecutar('caja.reabrir', solicitud, { id, motivo }, async (manager) => {
      await this.bloquear(manager, id, actor);
      await manager.query(
        `UPDATE contabilidad.cierre_caja SET estado = 'REABIERTO', reabierto_en = clock_timestamp(), reabierto_por = $2,
                motivo_reapertura = $3 WHERE id_cierre = $1`,
        [id, actor, motivo],
      );
      return this.obtener(id, manager);
    });
    return { success: true, message: `Cierre ${String(data.numero)} reabierto. El cajero debe cerrar de nuevo.`, data };
  }

  /** Toma el turno de la caja y después el cierre, en el mismo orden que quien cierra. */
  private async bloquear(manager: EntityManager, id: string, actor: string): Promise<void> {
    if (!/^[1-9]\d{0,17}$/.test(id)) throw noEncontrado();
    const leer = async (bloqueo: string) =>
      (
        (await manager.query(
          `SELECT ${ESTADO_ACTUAL} FROM contabilidad.cierre_caja c WHERE c.id_cierre = $1 ${bloqueo}`,
          [id],
        )) as Fila[]
      )[0];
    const caja = await leer('');
    if (!caja) throw noEncontrado();
    if (String(caja.id_cajero) === String(actor)) {
      throw new ErrorNegocio(HttpStatus.FORBIDDEN, 'Es tu propia caja: debe revisarla o reabrirla otra persona.', {
        code: 'SEPARACION_DE_FUNCIONES',
      });
    }
    await manager.query('SELECT contabilidad.fn_caja_turno($1, $2, $3::date, true)', [
      caja.id_cajero,
      caja.id_tienda,
      caja.fecha,
    ]);
    if ((await leer('FOR UPDATE')).estado === 'REABIERTO') {
      throw new ErrorNegocio(HttpStatus.CONFLICT, 'Este cierre ya se reabrió. Busca el que lo reemplaza.', {
        code: 'CIERRE_REABIERTO',
      });
    }
  }
}

const noEncontrado = () =>
  new ErrorNegocio(HttpStatus.NOT_FOUND, 'No se encontró el cierre.', { code: 'NO_ENCONTRADO' });
