import { Injectable } from '@nestjs/common';
import { YA_NO_PUEDE } from '../../../common/permisos/permisos-efectivos';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { parametro } from '../../agenda/agenda.errores';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { Db, exigirId, instante, noEncontrado, nombreDe } from '../cobros.comun';
import type { ClaseCargo, TipoRenglon } from './cobro.dto';
import type { SesionCobros } from './sesion-cobros';

export type EstadoCobro = 'POR_REVISAR' | 'OBSERVADO' | 'REVISADO' | 'ANULADO';
export const ESTADOS_COBRO: EstadoCobro[] = ['POR_REVISAR', 'OBSERVADO', 'REVISADO', 'ANULADO'];

export interface RebajaDelCobro {
  id: string;
  numero: string;
  id_partida: string;
  importe: string;
  motivo: string;
  estado: 'POR_AUTORIZAR' | 'POR_REVISAR' | 'REVISADA' | 'RECHAZADA' | 'ANULADA';
}

export interface RenglonFila {
  tipo: TipoRenglon;
  concepto: string;
  importe: string;
  id_partida: string | null;
  id_cita: string | null;
  /** De lo que se pagó antes de que contabilidad lo confirmara. */
  id_declaracion: string | null;
  id_paquete: string | null;
  id_paquete_alumno: string | null;
  /** De un paquete: las horas que compró y hasta cuándo sirven. */
  minutos: number | null;
  vence: string | null;
  debe: string | null;
  id_bien: string | null;
  cantidad: string | null;
  precio: string | null;
  /** De un producto, el del catálogo cuando se cobró. Nulo si no tenía. */
  precio_lista: string | null;
  id_castigo: string | null;
  clase: ClaseCargo | null;
  fecha_origen: string | null;
}

export interface CobroFila {
  id: string;
  numero: string;
  fecha: string;
  registrado_en: string;
  cobrado_por: { id: string; nombre: string };
  /** Todos los que lo registraron o corrigieron: ninguno puede revisarlo. */
  cobradores: string[];
  /** Quien lo cobró se fue o ya no cobra: lo observado lo corrige contabilidad. */
  cobrador_de_baja: boolean;
  tienda: { id: string; nombre: string } | null;
  alumno: { id: string; nombre: string } | null;
  /** El documento anulado cuyo pago por QR quedó aquí a favor. No admite efectivo. */
  viene_de: string | null;
  estado: EstadoCobro;
  version: number;
  version_fila: number;
  total: string;
  efectivo: string;
  vuelto: string;
  qr: string;
  referencia_qr: string | null;
  /** De cuánto fue ese pago entero, si alguien lo escribió porque se reparte. */
  qr_total: string | null;
  saldo_a_favor: string;
  debe: string;
  queda_a_favor: string;
  observacion: string | null;
  motivo_correccion: string | null;
  motivo_observado: string | null;
  motivo_anulacion: string | null;
  revisado: { por: string; en: string; efectivo_recibido: string; motivo_diferencia: string | null } | null;
  fecha_contable: string | null;
  id_asiento: string | null;
  numero_asiento: string | null;
  renglones: RenglonFila[];
  rebajas: RebajaDelCobro[];
}

const COLUMNAS = `c.id_cobro::text AS id, c.numero, c.fecha::text, ${instante('c.fecha_registro')} AS registrado_en,
  json_build_object('id', c.id_usuario_creador::text, 'nombre', ${nombreDe('u')}) AS cobrado_por,
  (SELECT json_agg(DISTINCT e.id_usuario::text) FROM contabilidad.cobro_caja_evento e
    WHERE e.id_cobro = c.id_cobro AND e.tipo IN ('REGISTRADO', 'CORREGIDO')) AS cobradores,
  ${YA_NO_PUEDE('c.id_usuario_creador', 'CAJA.COBRO.REGISTRAR')} AS cobrador_de_baja,
  CASE WHEN t.id_tienda IS NOT NULL THEN json_build_object('id', t.id_tienda::text, 'nombre', t.nombre) END AS tienda,
  CASE WHEN c.id_estudiante IS NOT NULL THEN json_build_object('id', c.id_estudiante::text, 'nombre', ${nombreDe('a')}) END AS alumno,
  c.viene_de, c.estado, c.version, c.version_registro AS version_fila, c.total::text, c.efectivo::text, c.vuelto::text, c.qr::text, c.referencia_qr,
  (SELECT g.monto::text FROM contabilidad.pago_qr_parte h JOIN contabilidad.pago_qr g USING (referencia)
    WHERE h.documento = c.numero AND g.monto_escrito) AS qr_total,
  c.saldo_a_favor::text, c.debe::text, c.queda_a_favor::text, c.observacion, c.motivo_correccion, c.motivo_observado, c.motivo_anulacion,
  CASE WHEN c.revisado_por IS NOT NULL THEN json_build_object('por', ${nombreDe('v')}, 'en', ${instante('c.revisado_en')},
    'efectivo_recibido', c.efectivo_recibido::text, 'motivo_diferencia', c.motivo_diferencia) END AS revisado,
  c.fecha_contable::text, c.id_transaccion::text AS id_asiento, n.numero AS numero_asiento,
  (SELECT json_agg(json_build_object('tipo', CASE WHEN r.id_declaracion IS NULL THEN r.tipo ELSE 'POR_CONFIRMAR' END, 'concepto', r.concepto, 'importe', r.importe::text, 'id_partida', r.id_partida::text,
            'id_cita', r.id_cita::text, 'id_declaracion', r.id_declaracion::text, 'id_paquete', q.id_paquete::text, 'id_paquete_alumno', r.id_paquete_alumno::text, 'debe', COALESCE(q.debe, r.debe)::text,
            'minutos', q.minutos, 'vence', q.vence, 'id_bien', r.id_bien::text, 'cantidad', trim_scale(r.cantidad)::text, 'precio', r.precio_unitario::text, 'precio_lista', r.precio_lista::text, 'id_castigo', r.id_castigo::text,
            'clase', r.clase_cargo, 'fecha_origen', r.fecha_origen::text)
            ORDER BY r.orden)
     FROM contabilidad.cobro_caja_renglon r LEFT JOIN contabilidad.paquete_alumno q USING (id_paquete_alumno)
    WHERE r.id_cobro = c.id_cobro AND r.version = c.version) AS renglones,
  (SELECT COALESCE(json_agg(json_build_object('id', b.id_rebaja::text, 'numero', b.numero, 'id_partida', b.id_partida::text, 'importe', b.importe::text,
            'motivo', b.motivo, 'estado', b.estado) ORDER BY b.id_rebaja), '[]') FROM contabilidad.rebaja_deuda b
    WHERE b.id_cobro = c.id_cobro AND (b.estado <> 'ANULADA' OR c.estado = 'ANULADO')) AS rebajas`;
const TABLAS = `contabilidad.cobro_caja c
  LEFT JOIN persona.persona u ON u.id_persona = c.id_usuario_creador LEFT JOIN persona.persona a ON a.id_persona = c.id_estudiante
  LEFT JOIN persona.persona v ON v.id_persona = c.revisado_por LEFT JOIN infraestructura.tienda t ON t.id_tienda = c.id_tienda
  LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = c.id_transaccion`;

const QUE = 'No se encontró el cobro.';
const FILTROS = ['desde', 'hasta', 'estado', 'pagina', 'limite'];

/** `pagina` empieza en 1; `limite` llega a 100. */
export function leerPagina(query: Record<string, unknown>): { limite: number; salto: number; pagina: number } {
  const leer = (nombre: 'pagina' | 'limite', siFalta: number, maximo: number) => {
    const valor = query[nombre];
    if (valor === undefined || valor === '') return siFalta;
    if (typeof valor !== 'string' || !/^[1-9]\d{0,5}$/.test(valor)) {
      throw parametro(nombre, `El parámetro ${nombre} debe ser un número desde 1.`);
    }
    return Math.min(Number(valor), maximo);
  };
  const [pagina, limite] = [leer('pagina', 1, 999_999), leer('limite', 20, 100)];
  return { pagina, limite, salto: (pagina - 1) * limite };
}

export function soloFiltros(query: Record<string, unknown>, admitidos: string[]): void {
  const ajeno = Object.keys(query).find((nombre) => !admitidos.includes(nombre));
  if (ajeno) throw parametro(ajeno.slice(0, 40), `El filtro ${ajeno.slice(0, 40)} no es válido aquí.`);
}

@Injectable()
export class CobroLectura {
  async fila(db: Db, id: string): Promise<CobroFila> {
    const [fila] = (await db.query(`SELECT ${COLUMNAS} FROM ${TABLAS} WHERE c.id_cobro = $1`, [
      exigirId(id, QUE),
    ])) as CobroFila[];
    if (!fila) throw noEncontrado(QUE);
    return fila;
  }

  /** El recibo. Lo ajeno responde como lo inexistente. */
  async recibo(db: Db, sesion: SesionCobros, id: string) {
    const fila = await this.fila(db, id);
    if (!sesion.veTodos && fila.cobrado_por.id !== sesion.idPersona) throw noEncontrado(QUE);
    const [historial, saldo] = await Promise.all([
      db.query(
        `SELECT e.tipo, e.version, ${instante('e.momento')} AS momento, ${nombreDe('p')} AS por, e.motivo, e.pago
           FROM contabilidad.cobro_caja_evento e LEFT JOIN persona.persona p ON p.id_persona = e.id_usuario
          WHERE e.id_cobro = $1 ORDER BY e.id_evento`,
        [id],
      ),
      fila.alumno ? this.saldoDe(db, fila.alumno.id) : null,
    ]);
    return { ...this.vista(sesion, fila), historial, saldo };
  }

  async listar(db: Db, sesion: SesionCobros, propietario: string | null, query: Record<string, unknown>) {
    soloFiltros(query, FILTROS);
    const { limite, salto, pagina } = leerPagina(query);
    const estados = typeof query.estado === 'string' && query.estado ? query.estado.split(',') : ESTADOS_COBRO;
    if (!estados.every((estado) => (ESTADOS_COBRO as string[]).includes(estado))) {
      throw parametro('estado', 'Ese estado no existe.');
    }
    const valores = [
      propietario,
      query.desde ? exigirFecha(query.desde, 'desde') : null,
      query.hasta ? exigirFecha(query.hasta, 'hasta') : null,
      estados,
    ];
    const donde = `($1::bigint IS NULL OR c.id_usuario_creador = $1) AND ($2::date IS NULL OR c.fecha >= $2) AND ($3::date IS NULL OR c.fecha <= $3)
      AND c.estado = ANY ($4::text[])`;
    const [[resumen], filas] = (await Promise.all([
      db.query(
        `SELECT COUNT(*)::int AS total, COALESCE(SUM(c.efectivo) FILTER (WHERE c.estado <> 'ANULADO'), 0)::numeric(14,2)::text AS efectivo,
                COALESCE(SUM(c.qr) FILTER (WHERE c.estado <> 'ANULADO'), 0)::numeric(14,2)::text AS qr FROM contabilidad.cobro_caja c WHERE ${donde}`,
        valores,
      ),
      db.query(
        `SELECT ${COLUMNAS} FROM ${TABLAS} WHERE ${donde} ORDER BY c.fecha DESC, c.id_cobro DESC LIMIT ${limite} OFFSET ${salto}`,
        valores,
      ),
    ])) as [Array<{ total: number; efectivo: string; qr: string }>, CobroFila[]];
    const { total, efectivo, qr } = resumen;
    return { total, pagina, limite, totales: { efectivo, qr }, cobros: filas.map((fila) => this.vista(sesion, fila)) };
  }

  /** Lo que ve la persona: el pago junto, cada renglón con su rebaja y lo que puede hacer. */
  vista(sesion: SesionCobros, fila: CobroFila) {
    const { cobradores: _, efectivo, vuelto, qr, referencia_qr, qr_total, saldo_a_favor, ...resto } = fila;
    const { rebajas, renglones, debe, queda_a_favor, ...cobro } = resto;
    return {
      ...cobro,
      /** No entró dinero: el comprobante es de una deuda, no de un pago. */
      solo_deuda: debe === cobro.total,
      pago: { efectivo, vuelto, qr, referencia_qr, qr_total, saldo_a_favor, debe, queda_a_favor },
      renglones: renglones.map((renglon) => ({
        ...renglon,
        rebaja: rebajas.find(({ id_partida }) => renglon.tipo === 'DEUDA' && id_partida === renglon.id_partida) ?? null,
      })),
      acciones: accionesDeCobro(sesion, fila),
    };
  }

  /** Lo que le queda después de este cobro. Lo que espera el check va aparte. */
  private async saldoDe(db: Db, idEstudiante: string) {
    const [saldo] = (await db.query(
      `SELECT COALESCE((SELECT SUM(GREATEST(p.saldo - contabilidad.fn_apartado_partida(p.id_partida), 0)) FROM contabilidad.partida_abierta p
                         WHERE p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.id_estudiante = $1 AND p.saldo > 0), 0)::numeric(12,2)::text AS debe,
              contabilidad.fn_saldo_a_favor($1, ${AHORA}::date)::text AS a_favor,
              COALESCE((SELECT SUM(c.debe) FROM contabilidad.cobro_caja c WHERE c.id_estudiante = $1 AND c.estado IN ('POR_REVISAR', 'OBSERVADO')), 0)::numeric(12,2)::text AS debe_por_revisar,
              COALESCE((SELECT SUM(c.queda_a_favor + COALESCE((SELECT SUM(r.importe) FROM contabilidad.cobro_caja_renglon r
                                  WHERE r.id_cobro = c.id_cobro AND r.version = c.version AND r.tipo IN ('CLASE', 'ANTICIPO')), 0))
                          FROM contabilidad.cobro_caja c WHERE c.id_estudiante = $1 AND c.estado IN ('POR_REVISAR', 'OBSERVADO')), 0)::numeric(12,2)::text AS a_favor_por_revisar`,
      [idEstudiante],
    )) as Array<Record<'debe' | 'a_favor' | 'debe_por_revisar' | 'a_favor_por_revisar', string>>;
    return saldo;
  }
}

/** Los servicios lo vuelven a exigir. */
export function accionesDeCobro(
  sesion: SesionCobros,
  {
    estado,
    cobrado_por,
    cobradores,
    cobrador_de_baja,
    alumno,
  }: Pick<CobroFila, 'estado' | 'cobrado_por' | 'cobradores' | 'cobrador_de_baja' | 'alumno'>,
): string[] {
  const abierto = estado === 'POR_REVISAR' || estado === 'OBSERVADO';
  const ajeno = alumno?.id !== sesion.idPersona;
  const suyo = sesion.cobra && cobrado_por.id === sesion.idPersona;
  const otro = !cobradores.includes(sesion.idPersona);
  const revisa = sesion.revisa && ajeno && otro && estado === 'POR_REVISAR';
  const anula = abierto ? suyo || sesion.revisa : estado === 'REVISADO' && otro && sesion.revisa && sesion.revierte;
  return (
    [
      ['REVISAR', revisa],
      ['OBSERVAR', revisa],
      ['CORREGIR', (abierto && suyo) || (estado === 'OBSERVADO' && cobrador_de_baja && sesion.revisa && ajeno)],
      ['ANULAR', ajeno && anula],
    ] as Array<[string, boolean]>
  )
    .filter(([, si]) => si)
    .map(([accion]) => accion);
}
