import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RegistroAuditoriaService } from '../../../common/auditoria/registro-auditoria.service';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { celdaCsv } from '../../../common/propiedad/recurso-propio.service';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import type { Db } from '../cobros.comun';
import { DE_APLICADO, DE_COBRO, DESDE, DOCUMENTO, REBAJA_POR_REVISAR } from './deudas.lectura';
import { enLibros } from './en-libros';
import { QuienDebeLectura, TRAMOS } from './quien-debe.lectura';
import type { Responsable } from './responsable';

const HOY = `${AHORA}::date`;
const MAXIMO = 5000;
const NOMBRE_DEL_TRAMO: Record<string, string> = {
  de_0_a_30: 'De 0 a 30 días',
  de_31_a_60: 'De 31 a 60 días',
  de_61_a_90: 'De 61 a 90 días',
  mas_de_90: 'Más de 90 días',
};
const COLUMNAS = [
  ...['alumno', 'telefono', 'responsable', 'telefono_responsable', 'documento', 'concepto', 'fecha', 'dias', 'total'],
  ...[
    'pagado',
    'rebajado',
    'dado_por_perdido',
    'por_revisar_pagado',
    'por_revisar_rebajado',
    'saldo',
    'por_revisar',
    'tramo',
  ],
  ...['ultimo_pago', 'importe_ultimo_pago'],
  ...['ultima_gestion', 'resultado_gestion', 'promesa', 'importe_promesa', 'estado_promesa'],
];

interface Documento {
  id_estudiante: string;
  documento: string;
  concepto: string;
  fecha: string;
  dias: number;
  total: string;
  /** Solo lo que pagó: cada importe de la fila va una vez, y todos juntos suman el total. */
  pagado: string;
  rebajado: string;
  castigado: string;
  por_revisar_pagado: string;
  por_revisar_rebajado: string;
  saldo: string;
  /** Lo que quedó debiendo sin check: nunca en `saldo`, para que cada columna se pueda sumar. */
  por_revisar: string;
  tramo: string;
}
interface Alumno {
  id: string;
  nombre: string;
  telefono: string | null;
  responsable: Responsable;
  ultimo_pago: { fecha: string; importe: string } | null;
  ultima_gestion: { fecha: string; resultado: string } | null;
  promesa: { fecha: string; importe: string; estado: string } | null;
}

/** Los documentos de esos alumnos: los que están en los libros y los que nacieron en un cobro sin check. */
const DOCUMENTOS = `SELECT x.id_estudiante::text, x.documento, x.concepto, x.fecha::text, x.dias, x.total::numeric(14,2)::text, x.pagado::numeric(14,2)::text,
       x.ya_rebajado::numeric(14,2)::text AS rebajado, x.castigado::numeric(14,2)::text,
       (x.apartado - x.rebajado)::numeric(14,2)::text AS por_revisar_pagado, x.rebajado::numeric(14,2)::text AS por_revisar_rebajado, x.saldo::numeric(14,2)::text, x.nueva::numeric(14,2)::text AS por_revisar, x.tramo
  FROM (SELECT p.id_estudiante, ${DOCUMENTO('p.id_transaccion')} AS documento, COALESCE(k.concepto, t.glosa, '') AS concepto, ${DESDE} AS fecha, d.dias,
               p.importe AS total, p.aplicado - y.rebajado - y.castigado AS pagado, y.rebajado AS ya_rebajado, y.castigado, a.apartado, ${REBAJA_POR_REVISAR('p.id_partida')} AS rebajado, p.saldo - a.apartado AS saldo, 0 AS nueva,
               CASE ${Object.entries(TRAMOS)
                 .map(([tramo, si]) => `WHEN ${si.replace('dias', 'd.dias')} THEN '${tramo}'`)
                 .join(' ')} END AS tramo, 0 AS orden, p.id_partida AS id
          FROM contabilidad.partida_abierta p ${DE_APLICADO} JOIN contabilidad.transaccion t USING (id_transaccion) ${DE_COBRO}
         CROSS JOIN LATERAL (SELECT ${HOY} - ${DESDE} AS dias) d CROSS JOIN LATERAL (SELECT contabilidad.fn_apartado_partida(p.id_partida) AS apartado) a
         WHERE p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.saldo > 0
        UNION ALL
        SELECT r.id_estudiante, r.numero, r.concepto, r.desde, ${HOY} - r.desde, r.total, r.total - r.debe, 0, 0, 0, 0, 0, r.debe, 'POR_REVISAR', 1, COALESCE(r.id_renglon, r.id_paquete_alumno)
          FROM contabilidad.v_deuda_por_revisar r) x
 WHERE x.id_estudiante = ANY ($1::bigint[]) ORDER BY array_position($1::bigint[], x.id_estudiante::bigint), x.orden, x.fecha, x.id LIMIT ${MAXIMO + 1}`;

/** El reporte de cuentas por cobrar: un documento por fila y, al final, un resumen que cuadra con el mayor. */
@Injectable()
export class ExportarDeudas {
  constructor(
    private readonly dataSource: DataSource,
    private readonly quienDebe: QuienDebeLectura,
    private readonly auditoria: RegistroAuditoriaService,
  ) {}

  /** Una sola foto de la base: las filas y el resumen dicen lo mismo aunque se esté cobrando. */
  async csv(query: Record<string, unknown>): Promise<string> {
    const { filas, resumen } = await this.dataSource.transaction('REPEATABLE READ', (manager) =>
      this.leer(manager, query),
    );
    await this.auditoria.evento('EXPORTAR', 'contabilidad.partida_abierta', null, { filas: filas.length });
    const vacias = (una: unknown[]) => [...una, ...COLUMNAS.slice(una.length).map(() => '')];
    return `\uFEFF${[COLUMNAS, ...filas, vacias([]), ...resumen.map(vacias)]
      .map((una) => una.map(celdaCsv).join(';'))
      .join('\r\n')}\r\n`;
  }

  private async leer(db: Db, query: Record<string, unknown>) {
    const { base, enTramo, orden, valores } = this.quienDebe.filtros(query);
    const alumnos = (await this.quienDebe.filas(
      db,
      `${base} AND ${enTramo}`,
      orden,
      valores,
      `LIMIT ${MAXIMO + 1}`,
    )) as unknown as Alumno[];
    const documentos = (await db.query(DOCUMENTOS, [alumnos.map(({ id }) => id)])) as Documento[];
    if (alumnos.length > MAXIMO || documentos.length > MAXIMO) {
      throw new ErrorNegocio(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `Son más de ${MAXIMO} documentos. Elige un tramo o busca por nombre.`,
        { code: 'DEMASIADOS_REGISTROS' },
      );
    }
    const de = new Map(alumnos.map((alumno) => [alumno.id, alumno]));
    const filas = documentos.map((uno) => {
      const alumno = de.get(uno.id_estudiante) as Alumno;
      const { responsable, ultimo_pago: pago, ultima_gestion: gestion, promesa } = alumno;
      return [
        ...[alumno.nombre, alumno.telefono, responsable?.nombre, responsable?.telefono, uno.documento, uno.concepto],
        ...[uno.fecha, uno.dias, uno.total, uno.pagado, uno.rebajado, uno.castigado],
        ...[uno.por_revisar_pagado, uno.por_revisar_rebajado, uno.saldo, uno.por_revisar],
        NOMBRE_DEL_TRAMO[uno.tramo] ?? 'Por revisar',
        ...[pago?.fecha, pago?.importe, gestion?.fecha, gestion?.resultado],
        ...[promesa?.fecha, promesa?.importe, promesa?.estado],
      ];
    });
    const { totales } = await this.quienDebe.listar(db, query);
    return { filas, resumen: this.resumen(documentos, totales, await enLibros(db)) };
  }

  /** Primero lo que se descargó; después, todos los alumnos contra los libros. */
  private resumen(documentos: Documento[], totales: Record<string, unknown>, libros: Record<string, unknown>) {
    const cuantos = (tramo: string) => documentos.filter((uno) => uno.tramo === tramo).length;
    // De las filas de arriba, no de los totales de la pantalla: esos muestran todos los tramos aunque se elija uno.
    const suma = (tramo: string) =>
      aImporte(documentos.reduce((total, uno) => total + (uno.tramo === tramo ? aCentavos(uno.saldo) : 0), 0));
    return [
      ['Resumen de este reporte', 'documentos', 'importe'],
      ...Object.keys(TRAMOS).map((tramo) => [NOMBRE_DEL_TRAMO[tramo], cuantos(tramo), suma(tramo)]),
      ['Total por cobrar', documentos.length - cuantos('POR_REVISAR'), totales.debe],
      ['Ya cobrado, por revisar', '', totales.por_revisar_pagado],
      ['Rebajado, por revisar', '', totales.por_revisar_rebajado],
      ['Quedó debiendo, por revisar (no está en los libros)', cuantos('POR_REVISAR'), totales.debe_por_revisar],
      ['A favor de estos alumnos', '', totales.a_favor],
      [],
      ['Todos los alumnos y los libros', '', 'importe'],
      ['Por cobrar', '', libros.por_cobrar],
      ['Más lo ya cobrado o rebajado, por revisar', '', libros.por_revisar],
      ['Menos lo que está a favor en sus cuentas por cobrar', '', libros.a_favor_en_cuenta],
      ['Cuentas de los alumnos en el mayor', '', libros.de_alumnos],
      ['Sin alumno asignado', '', libros.sin_alumno],
      ['Total en el mayor', '', libros.total],
    ];
  }
}
