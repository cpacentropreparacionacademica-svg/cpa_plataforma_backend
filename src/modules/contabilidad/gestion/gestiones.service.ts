import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { exigirFecha, hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { conflicto, Fila, Gestion, invalido, leerId, noCumple } from './gestion.comun';
import { GestionRepository, nombreDe } from './gestion.repository';

/** `BALANCE_APERTURA…`: el balance con el que empezó el sistema, cargado antes de existir las gestiones. */
const APERTURAS_SUELTAS = `SELECT t.id_transaccion::text, n.numero, t.fecha_transaccion::text AS fecha, t.glosa
    FROM contabilidad.transaccion t LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
   WHERE t.sub_tipo_transaccion LIKE 'BALANCE\\_APERTURA%' AND t.id_transaccion_revertida IS NULL
     AND lower(COALESCE(t.estado_registro, 'activo')) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = t.id_transaccion)
     AND NOT EXISTS (SELECT 1 FROM contabilidad.asiento_de_gestion a WHERE a.id_transaccion = t.id_transaccion)
   ORDER BY t.fecha_transaccion, t.id_transaccion`;

/** Alta, consulta y fechas de los años contables. */
@Injectable()
export class GestionesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly repositorio: GestionRepository,
  ) {}

  async listar() {
    const gestiones = await this.repositorio.todas(this.dataSource.manager);
    const data = [];
    for (const gestion of gestiones) data.push(await this.describir(this.dataSource.manager, gestion));
    return { success: true, message: 'Gestiones contables.', data };
  }

  async obtener(id: string) {
    return {
      success: true,
      message: 'Gestión contable.',
      data: await this.ver(this.dataSource.manager, leerId(id, 'id')),
    };
  }

  async ver(manager: EntityManager, id: string) {
    return this.describir(manager, await this.repositorio.obtener(manager, id));
  }

  /** Fechas que se proponen: el año siguiente, o el del balance ya cargado si es la primera. */
  async sugerida() {
    const [[ultima], aperturas] = (await Promise.all([
      this.dataSource.query(`SELECT (fecha_fin + 1)::text AS inicio, (fecha_fin + interval '1 year')::date::text AS fin
         FROM contabilidad.gestion_contable ORDER BY fecha_fin DESC LIMIT 1`),
      this.dataSource.query(APERTURAS_SUELTAS),
    ])) as [Array<{ inicio: string; fin: string }>, Fila[]];
    const anio = String(aperturas[0]?.fecha ?? hoyLaPaz()).slice(0, 4);
    const [fecha_inicio, fecha_fin] = ultima ? [ultima.inicio, ultima.fin] : [`${anio}-01-01`, `${anio}-12-31`];
    const data = {
      fecha_inicio,
      fecha_fin,
      codigo: fecha_fin.slice(0, 4),
      primera: !ultima,
      apertura: ultima ? null : (aperturas[0] ?? null),
      aperturas: ultima ? [] : aperturas,
    };
    return { success: true, message: 'Fechas propuestas para la siguiente gestión.', data };
  }

  async crear(body: Fila, usuario?: string) {
    const [inicio, fin] = this.leerFechas(body);
    const elegida = body.id_apertura == null ? null : leerId(body.id_apertura, 'id_apertura');
    const data = await this.enTransaccion(async (manager) => {
      const gestion = await this.repositorio.crear(manager, inicio, fin, usuario);
      if (gestion.es_primera) await this.adoptarApertura(manager, gestion, elegida);
      return this.describir(manager, gestion);
    });
    return { success: true, message: `Gestión ${data.codigo} creada.`, data };
  }

  async editar(idTexto: string, body: Fila, usuario?: string) {
    const id = leerId(idTexto, 'id');
    const [inicio, fin] = this.leerFechas(body);
    const data = await this.enTransaccion(async (manager) => {
      const actual = await this.repositorio.obtener(manager, id, true);
      if (Number(body.version_fila) !== actual.version_fila) {
        throw conflicto('VERSION_DESACTUALIZADA', 'Otra persona cambió esta gestión. Revisa cómo quedó.');
      }
      await manager.query(
        `UPDATE contabilidad.gestion_contable SET fecha_inicio = $2, fecha_fin = $3 WHERE id_gestion = $1`,
        [id, inicio, fin],
      );
      const gestion = await this.repositorio.obtener(manager, id);
      const apertura = await this.repositorio.apertura(manager, id);
      if (apertura) this.exigirAperturaDentro(gestion, String(apertura.fecha));
      await this.repositorio.completarMeses(manager, gestion, usuario);
      return this.describir(manager, gestion);
    });
    return { success: true, message: `Gestión ${data.codigo} actualizada.`, data };
  }

  /** Enlaza el balance ya cargado. El asiento queda como está: ni se copia ni se toca. */
  private async adoptarApertura(manager: EntityManager, gestion: Gestion, elegida: string | null) {
    const candidatas = (await manager.query(APERTURAS_SUELTAS)) as Fila[];
    if (candidatas.length > 1 && !elegida) {
      throw conflicto(
        'APERTURA_DUPLICADA',
        'Hay más de un balance de apertura registrado. Elige cuál es el correcto y anula el otro.',
        {
          aperturas: candidatas,
        },
      );
    }
    const apertura = elegida ? candidatas.find((fila) => fila.id_transaccion === elegida) : candidatas[0];
    if (!apertura) {
      if (elegida)
        throw noCumple('id_apertura', 'Ese asiento no es un balance de apertura vigente.', 'REFERENCIA_INEXISTENTE');
      return;
    }
    this.exigirAperturaDentro(gestion, String(apertura.fecha));
    await manager.query(`SELECT 1 FROM contabilidad.transaccion WHERE id_transaccion = $1 FOR UPDATE`, [
      apertura.id_transaccion,
    ]);
    await this.repositorio.vincular(manager, {
      id: String(apertura.id_transaccion),
      idGestion: gestion.id_gestion,
      clase: 'APERTURA_INICIAL',
    });
  }

  private exigirAperturaDentro(gestion: Gestion, fecha: string): void {
    if (fecha >= gestion.fecha_inicio && fecha <= gestion.fecha_fin) return;
    throw noCumple(
      'fecha_inicio',
      `El balance de apertura es del ${fecha.split('-').reverse().join('/')}: tiene que caer dentro de la primera gestión.`,
      'REGLA_NO_CUMPLIDA',
    );
  }

  private leerFechas(body: Fila): [string, string] {
    const inicio = exigirFecha(body?.fecha_inicio, 'fecha_inicio');
    const fin = exigirFecha(body?.fecha_fin, 'fecha_fin');
    if (fin <= inicio)
      throw invalido('fecha_fin', 'La gestión tiene que terminar después de empezar.', 'FECHA_INVALIDA');
    return [inicio, fin];
  }

  private async describir(manager: EntityManager, gestion: Gestion) {
    const meses = (await manager.query(
      `SELECT id_periodo::text AS id, codigo, fecha_inicio::text, fecha_fin::text, estado
         FROM contabilidad.periodo_contable
        WHERE fecha_inicio BETWEEN $1 AND $2 AND lower(COALESCE(estado_registro, 'activo')) = 'activo'
        ORDER BY fecha_inicio`,
      [gestion.fecha_inicio, gestion.fecha_fin],
    )) as Array<{ estado: string; fecha_fin: string }>;
    const [cierre] = (await manager.query(
      `SELECT c.id_cierre::text AS id, c.numero, c.cerrado_en, ${nombreDe('p')} AS cerrado_por, c.cerrado_por::text AS id_cerrado_por
         FROM contabilidad.cierre_gestion c JOIN persona.persona p ON p.id_persona = c.cerrado_por
        WHERE c.id_gestion = $1 AND c.estado = 'VIGENTE'`,
      [gestion.id_gestion],
    )) as Fila[];
    const [{ siguiente, siguiente_cerrada }] = (await manager.query(
      `SELECT COUNT(*) > 0 AS siguiente, COUNT(*) FILTER (WHERE estado = 'CERRADA') > 0 AS siguiente_cerrada
         FROM contabilidad.gestion_contable WHERE fecha_inicio > $1`,
      [gestion.fecha_fin],
    )) as Array<{ siguiente: boolean; siguiente_cerrada: boolean }>;
    const apertura = await this.repositorio.apertura(manager, gestion.id_gestion);

    const cerrados = meses.filter((mes) => mes.estado === 'CERRADO');
    const cerrada = gestion.estado === 'CERRADA';
    const aperturaAbierta = !cerrados.some((mes) => !apertura || mes.fecha_fin >= String(apertura.fecha));
    const acciones = [
      !siguiente && !cerrados.length && gestion.estado === 'ABIERTA' && 'EDITAR',
      !cerrada && gestion.es_primera && aperturaAbierta && 'EDITAR_APERTURA',
      !cerrada && 'AJUSTAR',
      !cerrada && 'CERRAR',
      cerrada && !siguiente_cerrada && 'REABRIR',
    ].filter(Boolean);
    return {
      id: gestion.id_gestion,
      codigo: String(gestion.anio),
      anio: gestion.anio,
      fecha_inicio: gestion.fecha_inicio,
      fecha_fin: gestion.fecha_fin,
      estado: gestion.estado,
      version_fila: gestion.version_fila,
      es_primera: gestion.es_primera,
      terminada: hoyLaPaz() > gestion.fecha_fin,
      meses,
      meses_cerrados: cerrados.length,
      apertura,
      cierre: cierre ?? null,
      acciones,
    };
  }

  private async enTransaccion<T>(trabajo: (manager: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction(trabajo);
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
  }
}
