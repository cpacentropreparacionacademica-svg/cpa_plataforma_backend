import { Injectable } from '@nestjs/common';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { CuentasCobrosService, CuentasDeCobro } from '../cuentas-cobros.service';
import { CORRECCION_FIN, Db, exigirId, instante, noEncontrado, nombreDe } from '../cobros.comun';
import { AlumnoDelAsiento, lineasDeDeclaracion } from '../dominio/asiento-declaracion';
import { normalizarReferencia } from '../dominio/cuadre';
import { PagoQr, PagosQrService } from '../pagos-qr/pagos-qr.service';
import { comprobantes, enBanco } from '../por-revisar/en-banco';
import { conLoPagado } from './pagado-en-caja';
import { asientosReales, AsientoVisto, LineaReal, sumaDebe } from './asiento-real';

export interface AlumnoDeclarado extends AlumnoDelAsiento {
  nombre: string;
  falta: boolean;
  referencia_qr: string | null;
  minutos_paquete: number;
  /** Los que todavía esperan que se confirme su venta: esta clase se confirma después. */
  paquetes_sin_confirmar: Array<{ id: string; numero: string; estado: string }>;
  /** Cuánto podría pagar con lo que ya tenía a favor, contando lo que esta clase apartó. */
  saldo_a_favor_disponible: string;
  /** Qué parte de «debe» ya se cobró en caja: al confirmar no queda como deuda. */
  pagado_en_caja: string;
  descuento_motivo: string | null;
  descuento_por: string | null;
  /** Precio de lista menos la rebaja. */
  total_acordado: string;
}

export interface DeclaracionFila {
  id: string;
  numero: string;
  version: number;
  version_fila: number;
  origen: 'CLASE' | 'FALTA' | 'CANCELACION_TARDIA' | 'MATRICULA';
  estado: 'POR_CONFIRMAR' | 'OBSERVADA' | 'CONFIRMADA' | 'RETIRADA';
  observacion: string | null;
  /** Nulos en una matrícula, igual que la hora, el tutor y la materia. */
  id_cita: string | null;
  id_clase: string | null;
  numero_clase: string | null;
  numero_asiento: string | null;
  id_transaccion: string | null;
  fecha: string;
  fecha_contable: string | null;
  hora_inicio: string | null;
  hora_fin: string | null;
  tutor: { id: string; nombre: string; color: number | null } | null;
  materia: { id: string; nombre: string } | null;
  /** Solo en una matrícula. `grupo` incluye el nombre del curso. */
  curso: { id: string; nombre: string; grupo: string; id_inscripcion: string } | null;
  efectivo_recibido: string | null;
  qr_recibido: string | null;
  /** Por qué se confirmó con otro efectivo. */
  motivo_diferencia: string | null;
  alumnos: AlumnoDeclarado[];
  atraso: object | null;
  cierre_por: object | null;
  hora_inicio_real: string | null;
  hora_fin_real: string | null;
  fin_sin_confirmar: boolean;
  correccion_fin: { hora_anotada: string; motivo: string } | null;
  declarada: { por: string; en: string };
  confirmada: { por: string; en: string } | null;
  /** Personas que no pueden confirmarla: quienes la declararon alguna vez, el propio tutor y sus alumnos. */
  declarantes: string[];
}

/** Quién mira la bandeja y si puede confirmar. */
export interface SesionContable {
  idPersona: string;
  confirma: boolean;
}

/** En centavos. */
export const paquetesSinConfirmar = ({ alumnos }: Pick<DeclaracionFila, 'alumnos'>): string[] =>
  alumnos.flatMap(({ paquetes_sin_confirmar }) => paquetes_sin_confirmar.map(({ numero }) => numero));

export const rebajaPendiente = ({ alumnos }: Pick<DeclaracionFila, 'alumnos'>): number =>
  alumnos.reduce((total, { por_autorizar }) => total + aCentavos(por_autorizar), 0);

export const sumar = (alumnos: AlumnoDeclarado[], campo: 'efectivo' | 'qr'): number =>
  alumnos.reduce((total, alumno) => total + aCentavos(alumno[campo]), 0);

/** Lo que espera se atiende de lo más antiguo a lo más nuevo; lo ya resuelto se consulta al revés. */
const ORDEN = (sentido: 'ASC' | 'DESC') => `d.fecha ${sentido}, c.inicio ${sentido}, d.id_declaracion ${sentido}`;

/** `condicion` usa `d` y `c`. El costo de las horas es el que se fijó al reservarlas: no cambia al confirmar. */
const consulta = (condicion: string, resto = '', sentido: 'ASC' | 'DESC' = 'ASC') => `
WITH elegidas AS MATERIALIZED (
  SELECT d.* FROM contabilidad.declaracion_cobro d LEFT JOIN servicios_educativos.cita c USING (id_cita)
   WHERE ${condicion} ORDER BY ${ORDEN(sentido)} ${resto}),
costos AS (
  SELECT r.id_declaracion, p.id_estudiante, SUM(r.valor) AS costo,
         COALESCE(json_agg(json_build_object('id', p.id_paquete_alumno::text, 'numero', p.numero, 'estado', p.estado) ORDER BY p.id_paquete_alumno)
           FILTER (WHERE p.estado IN ('POR_CONFIRMAR', 'OBSERVADO')), '[]') AS sin_confirmar
    FROM (SELECT e.id_declaracion, k.id_paquete_alumno,
                 SUM(CASE k.tipo WHEN 'RESERVA' THEN k.minutos WHEN 'LIBERACION' THEN -k.minutos ELSE 0 END) AS minutos,
                 SUM(CASE k.tipo WHEN 'RESERVA' THEN k.valor WHEN 'LIBERACION' THEN -k.valor ELSE 0 END) AS valor
            FROM elegidas e JOIN contabilidad.paquete_movimiento k USING (id_declaracion) GROUP BY 1, 2) r
    JOIN contabilidad.paquete_alumno p USING (id_paquete_alumno) WHERE r.minutos > 0 GROUP BY 1, 2),
alumnos AS (
  SELECT a.id_declaracion, json_agg(json_build_object('id', a.id_estudiante::text, 'nombre', ${nombreDe('p')}, 'falta', a.falta,
           'precio', a.precio::text, 'efectivo', a.efectivo::text, 'qr', a.qr::text, 'referencia_qr', a.referencia_qr,
           'minutos_paquete', a.minutos_paquete, 'valor_paquete', a.valor_paquete::text,
           'costo_paquete', COALESCE(costos.costo, 0)::numeric(12,2)::text, 'paquetes_sin_confirmar', COALESCE(costos.sin_confirmar, '[]'),
           'saldo_a_favor', a.saldo_a_favor::text,
           'saldo_a_favor_disponible', CASE WHEN e.estado IN ('POR_CONFIRMAR', 'OBSERVADA')
             THEN contabilidad.fn_saldo_a_favor_sin(a.id_estudiante, e.fecha, e.id_declaracion) ELSE 0 END::numeric(12,2)::text,
           'saldo_en_deuda', CASE WHEN a.saldo_a_favor + caja.pagado > 0 AND e.estado IN ('POR_CONFIRMAR', 'OBSERVADA') THEN (
             SELECT COALESCE(SUM(s.importe) FILTER (WHERE s.en_deuda), 0)
               FROM contabilidad.fn_elegir_saldo_a_favor(a.id_estudiante, e.fecha, a.saldo_a_favor + caja.pagado, COALESCE(e.id_cita, -e.id_declaracion)) s) ELSE 0 END::numeric(12,2)::text,
           'debe', a.debe::text, 'pagado_en_caja', caja.pagado::text, 'queda_a_favor', a.queda_a_favor::text, 'descuento', a.descuento::text,
           'por_autorizar', a.por_autorizar::text, 'total_acordado', (a.precio - a.descuento - a.por_autorizar)::text,
           'descuento_motivo', a.descuento_motivo, 'descuento_por', CASE WHEN a.descuento_por IS NOT NULL THEN ${nombreDe('da')} END)
           ORDER BY ce.id_cita_estudiante) AS lista
    FROM elegidas e
    JOIN contabilidad.declaracion_alumno a ON a.id_declaracion = e.id_declaracion AND a.version = e.version
    JOIN persona.persona p ON p.id_persona = a.id_estudiante
    CROSS JOIN LATERAL (SELECT contabilidad.fn_pagado_en_caja(e.id_declaracion, a.id_estudiante) AS pagado) caja
    LEFT JOIN persona.persona da ON da.id_persona = a.descuento_por
    LEFT JOIN servicios_educativos.cita_estudiante ce ON ce.id_cita = e.id_cita AND ce.id_estudiante = a.id_estudiante
    LEFT JOIN costos ON costos.id_declaracion = a.id_declaracion AND costos.id_estudiante = a.id_estudiante
   GROUP BY a.id_declaracion)
SELECT d.id_declaracion::text AS id, d.numero, d.version, d.version_registro AS version_fila, d.origen, d.estado, d.observacion,
       d.id_cita::text, c.id_clase::text, c.numero AS numero_clase, n.numero AS numero_asiento, d.id_transaccion::text,
       d.fecha::text, d.fecha_contable::text, to_char(c.inicio, 'HH24:MI') AS hora_inicio, to_char(c.fin, 'HH24:MI') AS hora_fin,
       CASE WHEN d.id_tutor IS NOT NULL THEN json_build_object('id', d.id_tutor::text, 'nombre', ${nombreDe('pt')}, 'color', color.color) END AS tutor,
       CASE WHEN c.id_cita IS NOT NULL THEN json_build_object('id', c.id_materia_tree::text, 'nombre', m.nombre) END AS materia,
       CASE WHEN d.id_inscripcion IS NOT NULL THEN json_build_object('id', cv.id_curso_version::text, 'nombre', pe.nombre,
         'grupo', cv.nombre_version, 'id_inscripcion', d.id_inscripcion::text) END AS curso,
       d.efectivo_recibido::text, d.qr_recibido::text, d.motivo_diferencia, COALESCE(alumnos.lista, '[]') AS alumnos,
       CASE WHEN c.atraso_registrado IS NOT NULL THEN json_build_object('motivo', c.atraso_motivo, 'por', ${nombreDe('pa')},
         'registrada', ${instante('c.atraso_registrado')}) END AS atraso,
       CASE WHEN d.declarada_motivo IS NOT NULL THEN json_build_object('nombre', ${nombreDe('pd')}, 'motivo', d.declarada_motivo) END AS cierre_por,
       to_char(k.hora_llegada, 'HH24:MI:SS') AS hora_inicio_real, to_char(k.hora_salida, 'HH24:MI:SS') AS hora_fin_real,
       COALESCE(c.fin_sin_confirmar, false) AS fin_sin_confirmar, ${CORRECCION_FIN},
       json_build_object('por', ${nombreDe('pd')}, 'en', (SELECT ${instante('MAX(v.momento)')} FROM contabilidad.declaracion_evento v
         WHERE v.id_declaracion = d.id_declaracion AND v.tipo IN ('DECLARADA', 'CORREGIDA'))) AS declarada,
       CASE WHEN d.confirmada_por IS NOT NULL THEN json_build_object('por', ${nombreDe('pc')}, 'en', ${instante('d.confirmada_en')}) END AS confirmada,
       ARRAY(SELECT DISTINCT v.id_usuario::text FROM contabilidad.declaracion_evento v
              WHERE v.id_declaracion = d.id_declaracion AND v.tipo IN ('DECLARADA', 'CORREGIDA') AND v.id_usuario IS NOT NULL
             UNION SELECT t.id_persona::text WHERE t.id_persona IS NOT NULL
             UNION SELECT a.id_estudiante::text FROM contabilidad.declaracion_alumno a
              WHERE a.id_declaracion = d.id_declaracion AND a.version = d.version) AS declarantes
  FROM elegidas d
  LEFT JOIN servicios_educativos.cita c USING (id_cita)
  LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = c.id_clase
  LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
  LEFT JOIN persona.persona_tutor t ON t.id_tutor = d.id_tutor
  LEFT JOIN persona.persona pt ON pt.id_persona = t.id_persona
  LEFT JOIN servicios_educativos.inscripcion_curso ic ON ic.id_inscripcion = d.id_inscripcion
  LEFT JOIN servicios_educativos.curso_version cv ON cv.id_curso_version = ic.id_curso_version
  LEFT JOIN servicios_educativos.producto_educativo pe ON pe.id_producto_educativo = cv.id_producto_educativo
  LEFT JOIN LATERAL (SELECT k.color FROM servicios_educativos.agenda_calendario k WHERE k.id_tutor = d.id_tutor LIMIT 1) color ON true
  LEFT JOIN alumnos USING (id_declaracion)
  LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = d.id_transaccion
  LEFT JOIN persona.persona pa ON pa.id_persona = c.atraso_por
  LEFT JOIN persona.persona pd ON pd.id_persona = d.declarada_por
  LEFT JOIN persona.persona pc ON pc.id_persona = d.confirmada_por
 ORDER BY ${ORDEN(sentido)}`;

/** Lo contado en el banco, si no es lo declarado: se observa, no se confirma. */
function qrDistinto({ qr_recibido, alumnos }: DeclaracionFila): { declarado: string; recibido: string } | null {
  const declarado = sumar(alumnos, 'qr');
  if (qr_recibido === null || aCentavos(qr_recibido) === declarado) return null;
  return { declarado: aImporte(declarado), recibido: qr_recibido };
}

/** En una matrícula no hay tutor a quien anotarle la diferencia: también se observa. */
const efectivoDistinto = ({ origen, efectivo_recibido, alumnos }: DeclaracionFila): boolean =>
  origen === 'MATRICULA' && efectivo_recibido !== null && aCentavos(efectivo_recibido) !== sumar(alumnos, 'efectivo');

export const cuentaDeIngreso = ({ origen }: Pick<DeclaracionFila, 'origen'>) =>
  origen === 'MATRICULA' ? 'INGRESO_CURSO' : 'INGRESO';

@Injectable()
export class DeclaracionesLectura {
  constructor(
    private readonly cuentas: CuentasCobrosService,
    private readonly pagosQr: PagosQrService,
  ) {}

  async filas(
    db: Db,
    condicion: string,
    valores: unknown[],
    resto = '',
    sentido: 'ASC' | 'DESC' = 'ASC',
  ): Promise<DeclaracionFila[]> {
    return (await db.query(consulta(condicion, resto, sentido), valores)) as DeclaracionFila[];
  }

  async fila(db: Db, id: string): Promise<DeclaracionFila> {
    const que = 'No se encontró la declaración.';
    const [fila] = await this.filas(db, 'd.id_declaracion = $1', [exigirId(id, que)]);
    if (!fila) throw noEncontrado(que);
    return fila;
  }

  async una(db: Db, sesion: SesionContable, id: string) {
    const [vista] = await this.vistas(db, [await this.fila(db, id)], sesion, await this.cuentas.mapa(db));
    return vista;
  }

  async vistas(db: Db, filas: DeclaracionFila[], sesion: SesionContable, cuentas: CuentasDeCobro) {
    const referencias = filas.flatMap(({ alumnos }) => alumnos.map(({ referencia_qr }) => referencia_qr));
    const pagos = await this.pagosQr.de(
      db,
      referencias.filter((referencia): referencia is string => referencia !== null),
    );
    const reales = await asientosReales(
      db,
      filas.flatMap(({ id_transaccion }) => id_transaccion ?? []),
    );
    const banco = await enBanco(
      db,
      filas.map(({ fecha, alumnos }) => ({ fecha, referencias: comprobantes(alumnos) })),
    );
    return filas.map((fila, i) => ({
      ...this.vista(fila, sesion, pagos, banco[i]),
      asiento_propuesto: this.asiento(fila, cuentas, reales),
    }));
  }

  private vista(fila: DeclaracionFila, sesion: SesionContable, pagos: Map<string, PagoQr>, en_banco: boolean | null) {
    const { declarantes, id_transaccion, id_clase: _clase, ...declaracion } = fila;
    const abierta = fila.estado === 'POR_CONFIRMAR' || fila.estado === 'OBSERVADA';
    const suya = declarantes.includes(sesion.idPersona);
    const porAutorizar = rebajaPendiente(fila);
    const espera = porAutorizar > 0 || paquetesSinConfirmar(fila).length > 0 || en_banco === false;
    const acciones = ['CONTAR', ...(espera ? [] : ['CONFIRMAR']), 'OBSERVAR'];
    const usaSaldo = fila.alumnos.some((a) => aCentavos(a.saldo_a_favor) + aCentavos(a.saldo_a_favor_disponible) > 0);
    if (usaSaldo) acciones.push('SALDO_A_FAVOR');
    return {
      ...declaracion,
      alumnos: fila.alumnos.map(({ saldo_en_deuda: _interno, ...alumno }) => ({
        ...alumno,
        // El pago entero y con quién se comparte: quien confirma lo busca una sola vez en el banco.
        pago_qr: (alumno.referencia_qr && pagos.get(normalizarReferencia(alumno.referencia_qr))) || null,
      })),
      id_asiento: id_transaccion,
      en_banco,
      qr_no_coincide: abierta ? qrDistinto(fila) : null,
      rebaja_por_autorizar: aImporte(porAutorizar),
      acciones: abierta && sesion.confirma && !suya ? acciones : [],
    };
  }

  /**
   * El registrado, si ya se confirmó. Antes, el que saldría; ninguno si el QR contado no es el
   * declarado: así no se puede confirmar, y mostrarlo diría que entró al banco lo que no entró.
   */
  private asiento(
    fila: DeclaracionFila,
    cuentas: CuentasDeCobro,
    reales: Map<string, LineaReal[]>,
  ): AsientoVisto | null {
    if (fila.estado === 'RETIRADA') return null;
    if (fila.estado !== 'CONFIRMADA')
      return qrDistinto(fila) || efectivoDistinto(fila) ? null : this.propuesta(fila, cuentas);
    const lineas = reales.get(fila.id_transaccion ?? '') ?? [];
    return {
      definitivo: true,
      fecha: fila.fecha_contable ?? fila.fecha,
      contado: true,
      lineas,
      total: sumaDebe(lineas),
    };
  }

  /** Mientras no se cuenta el dinero, se propone como si llegara todo lo declarado. */
  private propuesta(fila: DeclaracionFila, cuentas: CuentasDeCobro): AsientoVisto {
    const nombres = new Map(fila.alumnos.map(({ id, nombre }) => [id, nombre]));
    const lineas = lineasDeDeclaracion(
      fila.alumnos.map(conLoPagado),
      fila.tutor?.id ?? null,
      fila.efectivo_recibido ?? aImporte(sumar(fila.alumnos, 'efectivo')),
      cuentaDeIngreso(fila),
    );
    return {
      definitivo: false,
      fecha: fila.fecha,
      contado: fila.efectivo_recibido !== null,
      lineas: lineas.map((linea) => ({
        concepto: linea.concepto,
        cuenta: this.cuentas.describir(
          cuentas,
          linea,
          linea.concepto === 'CXC_TUTOR' ? (fila.tutor?.nombre ?? null) : (nombres.get(linea.titular ?? '') ?? null),
        ),
        debe: linea.debe,
        haber: linea.haber,
      })),
      total: sumaDebe(lineas),
    };
  }
}
