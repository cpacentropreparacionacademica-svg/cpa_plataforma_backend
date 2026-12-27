import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import type { AuthUser } from '../../../common/types/auth-user.type';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../../common/utils/payload-columnas.util';
import { parametro } from '../../agenda/agenda.errores';
import { AHORA_INSTANTE } from '../../agenda/servicios/citas.lectura';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import { Fila, instante, nombreDe } from '../cobros.comun';
import { DeclaracionesLectura, SesionContable } from './declaraciones.lectura';

const ESTADOS = ['POR_CONFIRMAR', 'OBSERVADA', 'CONFIRMADA', 'RETIRADA'];
const FILTROS = ['desde', 'hasta', 'estado', 'id_tutor', 'rebaja', 'origen', 'page', 'limit', 'offset'];

const CON_REBAJA = (alias: string, columna: string) => `EXISTS (SELECT 1 FROM contabilidad.declaracion_alumno r
  WHERE r.id_declaracion = ${alias}.id_declaracion AND r.version = ${alias}.version AND r.${columna} > 0)`;

export async function sesionContable(dataSource: DataSource, usuario: AuthUser | undefined): Promise<SesionContable> {
  const idPersona = String(usuario?.idPersona);
  const cuenta = await leerCuentaDeAcceso(dataSource, idPersona);
  const todo = cuenta.superUsuario || usuario?.es_super_usuario === true;
  return { idPersona, confirma: todo || cuenta.permisos.has('CONTABILIDAD.DECLARACION.CONFIRMAR') };
}

/** La bandeja del contador: lo que falta revisar, con el asiento que saldría. */
@Injectable()
export class BandejaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: DeclaracionesLectura,
    private readonly cuentas: CuentasCobrosService,
  ) {}

  async listar(usuario: AuthUser | undefined, query: Record<string, unknown>) {
    const sesion = await sesionContable(this.dataSource, usuario);
    const { condicion, valores, sentido } = this.filtros(query);
    const { limit, offset } = leerPaginacion(query);
    const [filas, [resumen], cuentas] = await Promise.all([
      this.lectura.filas(
        this.dataSource,
        condicion,
        valores,
        `LIMIT ${Math.min(limit, 100)} OFFSET ${offset}`,
        sentido,
      ),
      this.dataSource.query(
        `SELECT ${AHORA_INSTANTE} AS ahora, (SELECT COUNT(*)::int FROM contabilidad.declaracion_cobro d WHERE ${condicion}) AS total,
                COUNT(*) FILTER (WHERE estado = 'POR_CONFIRMAR')::int AS por_confirmar,
                COUNT(*) FILTER (WHERE estado = 'OBSERVADA')::int AS observadas,
                COUNT(*) FILTER (WHERE origen = 'MATRICULA')::int AS matriculas,
                COUNT(*) FILTER (WHERE ${CON_REBAJA('declaracion_cobro', 'por_autorizar')})::int AS rebajas_por_autorizar,
                (SELECT COUNT(*)::int FROM contabilidad.paquete_alumno WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND id_cobro IS NULL) AS paquetes_por_confirmar
           FROM contabilidad.declaracion_cobro WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADA')`,
        valores,
      ) as Promise<
        Array<{
          ahora: string;
          total: number;
          por_confirmar: number;
          observadas: number;
          matriculas: number;
          rebajas_por_autorizar: number;
          paquetes_por_confirmar: number;
        }>
      >,
      this.cuentas.mapa(this.dataSource),
    ]);
    const { ahora, total, ...pendientes } = resumen;
    return {
      ahora,
      total,
      resumen: pendientes,
      cuentas,
      declaraciones: await this.lectura.vistas(this.dataSource, filas, sesion, cuentas),
    };
  }

  async una(usuario: AuthUser | undefined, id: string) {
    return this.lectura.una(this.dataSource, await sesionContable(this.dataSource, usuario), id);
  }

  /** Quién hizo qué y qué se declaró en cada versión. */
  async historial(id: string) {
    const { numero } = await this.lectura.fila(this.dataSource, id);
    const [eventos, versiones] = (await Promise.all([
      this.dataSource.query(
        `SELECT v.tipo, v.version, ${instante('v.momento')} AS momento, ${nombreDe('p')} AS por, v.motivo,
                v.efectivo_recibido::text, v.qr_recibido::text, n.numero AS numero_asiento
           FROM contabilidad.declaracion_evento v LEFT JOIN persona.persona p ON p.id_persona = v.id_usuario
           LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
          WHERE v.id_declaracion = $1 ORDER BY v.id_evento`,
        [id],
      ),
      this.dataSource.query(
        `SELECT a.version, json_agg(json_build_object('id', a.id_estudiante::text, 'nombre', ${nombreDe('p')}, 'falta', a.falta,
                  'precio', a.precio::text, 'efectivo', a.efectivo::text, 'qr', a.qr::text, 'referencia_qr', a.referencia_qr,
                  'minutos_paquete', a.minutos_paquete, 'valor_paquete', a.valor_paquete::text,
                  'saldo_a_favor', a.saldo_a_favor::text, 'debe', a.debe::text, 'queda_a_favor', a.queda_a_favor::text,
                  'descuento', a.descuento::text, 'por_autorizar', a.por_autorizar::text) ORDER BY a.id_estudiante) AS alumnos
           FROM contabilidad.declaracion_alumno a JOIN persona.persona p ON p.id_persona = a.id_estudiante
          WHERE a.id_declaracion = $1 GROUP BY a.version ORDER BY a.version`,
        [id],
      ),
    ])) as [Fila[], Fila[]];
    return { id, numero, eventos, versiones };
  }

  private filtros(query: Record<string, unknown>) {
    for (const nombre of Object.keys(query)) {
      if (!FILTROS.includes(nombre))
        throw parametro(nombre.slice(0, 40), `El filtro ${nombre.slice(0, 40)} no es válido aquí.`);
    }
    const partes: string[] = [];
    const valores: unknown[] = [];
    const agregar = (sql: string, valor: unknown) => {
      valores.push(valor);
      partes.push(sql.replace('$?', `$${valores.length}`));
    };
    const estados = typeof query.estado === 'string' && query.estado ? query.estado.split(',') : ESTADOS.slice(0, 2);
    if (!estados.every((estado) => ESTADOS.includes(estado))) throw parametro('estado', 'Ese estado no existe.');
    agregar('d.estado = ANY ($?::text[])', estados);
    if (query.desde) agregar('d.fecha >= $?::date', exigirFecha(query.desde, 'desde'));
    if (query.hasta) agregar('d.fecha <= $?::date', exigirFecha(query.hasta, 'hasta'));
    if (query.id_tutor) {
      if (!/^[1-9]\d{0,17}$/.test(String(query.id_tutor))) throw parametro('id_tutor', 'Ese tutor no es válido.');
      agregar('d.id_tutor = $?', query.id_tutor);
    }
    if (query.origen) {
      if (query.origen !== 'CLASES' && query.origen !== 'MATRICULA')
        throw parametro('origen', 'Filtra por CLASES o MATRICULA.');
      partes.push(`(d.origen = 'MATRICULA') = ${query.origen === 'MATRICULA'}`);
    }
    if (query.rebaja) {
      if (query.rebaja !== 'SI' && query.rebaja !== 'POR_AUTORIZAR') {
        throw parametro('rebaja', 'Filtra por SI o POR_AUTORIZAR.');
      }
      partes.push(CON_REBAJA('d', query.rebaja === 'SI' ? 'descuento + r.por_autorizar' : 'por_autorizar'));
    }
    const pendientes = estados.some((estado) => ESTADOS.indexOf(estado) < 2);
    return { condicion: partes.join(' AND '), valores, sentido: pendientes ? ('ASC' as const) : ('DESC' as const) };
  }
}
