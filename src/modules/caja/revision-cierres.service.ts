import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { leerCuentaDeAcceso } from '../../common/permisos/permisos-efectivos';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../common/idempotencia/idempotencia.service';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';
import { COLUMNAS_CIERRE_DE_TODOS, DESDE_CIERRE, REQUIERE_REVISION, seleccionar } from './cierre-caja.consulta';
import { Filtros, leerFiltros } from './filtros';
import { RevisarCierreDto } from './dto/cierre-caja.dto';

type Fila = Record<string, unknown>;

const FILTROS: Filtros = {
  desde: { sql: 'c.fecha >= $?::date', valido: /./ },
  hasta: { sql: 'c.fecha <= $?::date', valido: /./ },
  id_cajero: { sql: 'c.id_cajero = $?::bigint', valido: /^\d{1,18}$/ },
  id_tienda: { sql: 'c.id_tienda = $?::bigint', valido: /^\d{1,18}$/ },
  estado: { sql: 'c.estado = $?', valido: /^(CERRADO|REVISADO|REABIERTO)$/ },
  con_diferencia: { sql: '(c.diferencia <> 0) = $?::boolean', valido: /^(true|false)$/ },
  requiere_revision: { sql: `${REQUIERE_REVISION} = $?::boolean`, valido: /^(true|false)$/ },
};
const COLUMNAS = seleccionar(COLUMNAS_CIERRE_DE_TODOS);
const ESTADO_ACTUAL = `c.estado, c.id_cajero, c.cerrado_por, c.id_tienda, c.fecha::text AS fecha`;

/** Los cierres de todas las cajas, para quien los controla. */
@Injectable()
export class RevisionCierresService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
  ) {}

  async listar(query: Record<string, unknown>, actor: string) {
    const { limit, offset } = leerPaginacion(query);
    const { where, valores } = leerFiltros(FILTROS, query);
    // Para contar, mirar lo posterior de cada cierre solo hace falta si se filtra por ello.
    const contar = query.requiere_revision ? DESDE_CIERRE : 'contabilidad.cierre_caja c';
    const [[{ total }], data] = (await Promise.all([
      this.dataSource.query(`SELECT COUNT(*)::int AS total FROM ${contar} WHERE ${where}`, valores),
      this.dataSource.query(
        `SELECT ${COLUMNAS} FROM ${DESDE_CIERRE} WHERE ${where}
          ORDER BY c.fecha DESC, c.id_cierre DESC LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Array<{ total: number }>, Fila[]];
    const cierres = await this.paraQuienMira(data, actor);
    return { success: true, message: 'Cierres de caja.', data: cierres, total, limit, offset };
  }

  /** El cierre con cada venta y anulación de esa caja, y cuáles llegaron después. */
  async obtener(id: string, actor: string, db: Pick<EntityManager, 'query'> = this.dataSource): Promise<Fila> {
    const [cierre] = /^[1-9]\d{0,17}$/.test(id)
      ? ((await db.query(`SELECT ${COLUMNAS} FROM ${DESDE_CIERRE} WHERE c.id_cierre = $1`, [id])) as Fila[])
      : [];
    if (!cierre) throw noEncontrado();
    const movimientos: unknown = await db.query(
      `SELECT d.id_transaccion AS id_movimiento, d.tipo, m.id_venta, m.id_paquete_alumno AS id_paquete, m.id_cobro, m.glosa AS detalle, d.efectivo, d.qr,
              to_char(m.fecha_registro, 'YYYY-MM-DD"T"HH24:MI:SS') AS registrado, false AS posterior_al_cierre
         FROM contabilidad.cierre_caja_movimiento d
         LEFT JOIN contabilidad.v_movimiento_caja m ON m.id = d.id_transaccion
        WHERE d.id_cierre = $1
       UNION ALL
       SELECT m.id, m.tipo, m.id_venta, m.id_paquete_alumno, m.id_cobro, m.glosa, m.efectivo::numeric(14,2), m.qr::numeric(14,2),
              to_char(m.fecha_registro, 'YYYY-MM-DD"T"HH24:MI:SS'), true
         FROM contabilidad.v_movimiento_caja m
        WHERE m.cajero = $2 AND m.id_tienda = $3 AND m.fecha = $4::date AND m.id_cierre = $1 AND m.posterior
        ORDER BY registrado, id_movimiento`,
      [id, cierre.id_cajero, cierre.id_tienda, cierre.fecha],
    );
    const [visto] = await this.paraQuienMira([cierre], actor);
    return { ...visto, movimientos };
  }

  /** `puede_revisar`: le falta el check, y quien mira tiene el permiso y no es su cajero ni quien la cerró. */
  private async paraQuienMira(cierres: Fila[], actor: string): Promise<Fila[]> {
    const { permisos, superUsuario } = await leerCuentaDeAcceso(this.dataSource, actor);
    const revisa = superUsuario || permisos.has('CAJA.CIERRES.REVISAR');
    return cierres.map((cierre) => ({
      ...cierre,
      puede_revisar:
        revisa &&
        cierre.requiere_revision === true &&
        ![cierre.id_cajero, cierre.id_cerrado_por].some((id) => id !== null && String(id) === String(actor)),
    }));
  }

  /** También sirve para volver a revisar uno al que le aparecieron movimientos posteriores. */
  async revisar(id: string, dto: RevisarCierreDto, actor: string, solicitud?: SolicitudIdempotente) {
    const data = await this.idempotencia.ejecutar('caja.revisar', solicitud, { id, ...dto }, async (manager) => {
      await this.bloquear(manager, id, actor, true);
      const { posteriores, requiere_revision } = await this.obtener(id, actor, manager);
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
      return this.obtener(id, actor, manager);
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
      return this.obtener(id, actor, manager);
    });
    return { success: true, message: `Cierre ${String(data.numero)} reabierto. El cajero debe cerrar de nuevo.`, data };
  }

  /** Toma el turno de la caja y después el cierre, en el mismo orden que quien cierra. */
  private async bloquear(manager: EntityManager, id: string, actor: string, revisa = false): Promise<void> {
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
    if (revisa && String(caja.cerrado_por) === String(actor)) {
      throw new ErrorNegocio(HttpStatus.FORBIDDEN, 'Tú cerraste esta caja: el check lo da otra persona.', {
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
