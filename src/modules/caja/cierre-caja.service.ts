import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../common/idempotencia/idempotencia.service';
import { AlcancePersona, exigirAlcance } from '../../common/propiedad/alcance-tutor';
import { RecursoPropioService } from '../../common/propiedad/recurso-propio.service';
import { exigirFecha, hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { TOTALES } from './cierre-caja.consulta';
import { CerrarCajaDto, explica } from './dto/cierre-caja.dto';
import { MIS_CIERRES } from './recursos-propios';

type Fila = Record<string, unknown>;
interface Caja {
  cajero: string;
  tienda: string;
  fecha: string;
}
interface Esperado {
  ventas: number;
  anulaciones: number;
  salidas: number;
  efectivo: string;
  qr: string;
  esperado: string;
  diferencia: string;
}

const DE_LA_CAJA = `FROM contabilidad.v_movimiento_caja m WHERE m.cajero = $1 AND m.id_tienda = $2 AND m.fecha = $3::date`;

/** El cajero cuenta su efectivo y cierra su día. Lo esperado lo pone el servidor. */
@Injectable()
export class CierreCajaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly propios: RecursoPropioService,
  ) {}

  /** Lo que hay por cerrar o ya se cerró en un día: una caja por cada tienda donde vendió. */
  async delDia(alcance: AlcancePersona, fecha?: string): Promise<Fila> {
    const dia = fecha ? exigirFecha(fecha, 'fecha') : hoyLaPaz();
    const cajas: unknown = await this.dataSource.query(
      `SELECT m.id_tienda, ti.nombre AS tienda, ${TOTALES}, m.id_cierre,
              COUNT(*) FILTER (WHERE m.posterior)::int AS posteriores
         FROM contabilidad.v_movimiento_caja m JOIN infraestructura.tienda ti ON ti.id_tienda = m.id_tienda
        WHERE m.cajero = $1 AND m.fecha = $2::date
        GROUP BY m.id_tienda, ti.nombre, m.id_cierre ORDER BY ti.nombre, m.id_tienda`,
      [exigirAlcance(alcance).idPersona, dia],
    );
    return { fecha: dia, cajas };
  }

  async cerrar(alcance: AlcancePersona, dto: CerrarCajaDto, solicitud?: SolicitudIdempotente) {
    const cajero = exigirAlcance(alcance).idPersona;
    const fecha = dto.fecha ? exigirFecha(dto.fecha, 'fecha') : hoyLaPaz();
    if (fecha > hoyLaPaz()) {
      throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'Todavía no se puede cerrar la caja de un día futuro.', {
        code: 'FECHA_INVALIDA',
        field: 'fecha',
      });
    }
    const data = await this.idempotencia.ejecutar('caja.cerrar', solicitud, dto, async (manager) => {
      const caja = { cajero, fecha, tienda: dto.id_tienda ?? (await this.unicaTienda(manager, cajero, fecha)) };
      const id = await this.guardar(manager, caja, dto);
      return this.propios.obtener(MIS_CIERRES, alcance, id, manager);
    });
    return { success: true, message: `Caja cerrada: ${String(data.numero)}.`, data };
  }

  private async guardar(manager: EntityManager, caja: Caja, dto: CerrarCajaDto): Promise<string> {
    const clave = [caja.cajero, caja.tienda, caja.fecha];
    // Espera a las ventas en curso de esta caja. Lo que sigue se lee después, ya con ellas dentro.
    await manager.query('SELECT contabilidad.fn_caja_turno($1, $2, $3::date, true)', clave);
    const [previo] = (await manager.query(
      `SELECT numero FROM contabilidad.cierre_caja
        WHERE id_cajero = $1 AND id_tienda = $2 AND fecha = $3::date AND estado <> 'REABIERTO'`,
      clave,
    )) as Array<{ numero: string }>;
    if (previo) {
      throw new ErrorNegocio(
        HttpStatus.CONFLICT,
        `Esta caja ya se cerró con el ${previo.numero}. Si hay que corregirla, pide que la reabran.`,
        { code: 'CAJA_YA_CERRADA', field: 'fecha' },
      );
    }

    const fondo = dto.fondo_cambio ?? 0;
    const [esperado] = (await manager.query(
      `SELECT t.*, ($5::numeric + t.efectivo)::numeric(14,2) AS esperado,
              ($4::numeric - $5::numeric - t.efectivo)::numeric(14,2) AS diferencia
         FROM (SELECT ${TOTALES} ${DE_LA_CAJA}) t`,
      [...clave, dto.efectivo_contado, fondo],
    )) as Esperado[];
    if (esperado.ventas + esperado.anulaciones + esperado.salidas === 0) throw sinMovimientos();
    const cuadra = Number(esperado.diferencia) === 0;
    if (!cuadra && !explica(dto.motivo_diferencia)) {
      const sentido = Number(esperado.diferencia) > 0 ? 'Sobran' : 'Faltan';
      throw new ErrorNegocio(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `${sentido} Bs ${esperado.diferencia.replace('-', '')}: se esperaban Bs ${esperado.esperado}${fondo ? ', contando el fondo de cambio' : ''}. Cuenta otra vez o explica la diferencia.`,
        { code: 'DATO_OBLIGATORIO', field: 'motivo_diferencia' },
      );
    }

    const [{ id_cierre }] = (await manager.query(
      `INSERT INTO contabilidad.cierre_caja (numero, id_cajero, id_tienda, fecha, ventas, anulaciones,
         efectivo_cobrado, qr_esperado, fondo_cambio, efectivo_contado, motivo_diferencia)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11) RETURNING id_cierre`,
      [
        await this.siguienteNumero(manager, caja.fecha.slice(0, 4)),
        ...clave,
        esperado.ventas,
        esperado.anulaciones,
        esperado.efectivo,
        esperado.qr,
        fondo,
        dto.efectivo_contado,
        cuadra ? null : dto.motivo_diferencia,
      ],
    )) as Array<{ id_cierre: string }>;
    await manager.query(
      `INSERT INTO contabilidad.cierre_caja_movimiento (id_cierre, id_transaccion, tipo, efectivo, qr)
       SELECT $4, m.id, m.tipo, m.efectivo, m.qr ${DE_LA_CAJA}`,
      [...clave, id_cierre],
    );
    return id_cierre;
  }

  /** Sin tienda indicada vale la única donde vendió ese día. Con varias hay que decirla. */
  private async unicaTienda(manager: EntityManager, cajero: string, fecha: string): Promise<string> {
    const tiendas = (await manager.query(
      `SELECT DISTINCT m.id_tienda FROM contabilidad.v_movimiento_caja m
        WHERE m.cajero = $1 AND m.fecha = $2::date AND m.id_tienda IS NOT NULL LIMIT 2`,
      [cajero, fecha],
    )) as Array<{ id_tienda: string }>;
    if (tiendas.length === 1) return tiendas[0].id_tienda;
    if (tiendas.length === 0) throw sinMovimientos();
    throw new ErrorNegocio(
      HttpStatus.BAD_REQUEST,
      'Ese día vendiste en varias tiendas: elige cuál caja vas a cerrar.',
      { code: 'VARIAS_TIENDAS', field: 'id_tienda' },
    );
  }

  /** Correlativo por año. Quien cierra a la vez espera: así no se repite ni se salta un número. */
  private async siguienteNumero(manager: EntityManager, gestion: string): Promise<string> {
    await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended('cpa.numero:CC-' || $1::text, 0))`, [gestion]);
    const [{ siguiente }] = (await manager.query(
      `SELECT COALESCE(MAX(split_part(numero, '-', 3)::int), 0) + 1 AS siguiente
         FROM contabilidad.cierre_caja WHERE numero LIKE 'CC-' || $1::text || '-%'`,
      [gestion],
    )) as Array<{ siguiente: number }>;
    return `CC-${gestion}-${String(siguiente).padStart(4, '0')}`;
  }
}

const sinMovimientos = () =>
  new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'Ese día no hubo ventas ni anulaciones en esta caja.', {
    code: 'CAJA_SIN_MOVIMIENTOS',
    field: 'fecha',
  });
