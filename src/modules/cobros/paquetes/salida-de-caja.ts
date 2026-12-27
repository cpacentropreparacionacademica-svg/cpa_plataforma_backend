import { Type } from 'class-transformer';
import { IsBoolean, IsOptional, ValidateNested } from 'class-validator';
import type { EntityManager } from 'typeorm';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import { EsId, EsMotivo } from '../../agenda/dto/cuerpo.pipe';
import { conflicto, Db, falta, Fila, hoyDe, nombreDe, regla } from '../cobros.comun';
import { MotivoDto } from '../declaraciones/bandeja.dto';

export class CajaElegidaDto {
  @EsId('Elige la caja.')
  id_cajero!: string;

  @EsId('Elige la caja.')
  id_tienda!: string;
}

/** Al anular algo pagado por QR: el dinero sigue en el banco, a favor del alumno. */
export class AnularReciboDto extends MotivoDto {
  @IsOptional()
  @IsBoolean({ message: 'Di si lo pagado por QR queda a favor del alumno.' })
  qr_a_favor?: boolean | null;
}

/** Y si se cobró en efectivo: de qué caja sale lo que se le entrega. */
export class AnularDto extends AnularReciboDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => CajaElegidaDto)
  caja?: CajaElegidaDto | null;

  @IsOptional()
  @EsMotivo('Escribe por qué no salió de una caja (de 3 a 200 letras).')
  fuera_de_caja?: string | null;
}

/** Lo que pidió quien entrega el dinero. Del libro diario llega sin validar. */
export interface SalidaPedida {
  caja?: unknown;
  fuera_de_caja?: unknown;
  qr_a_favor?: unknown;
}
export type Origen = { cajero: string; tienda: string; motivo: null } | { cajero: null; tienda: null; motivo: string };

const ID = /^\d{1,18}$/;

/** Cajas con movimiento ese día y sin cerrar, y la propia aunque todavía no haya movido nada. */
export async function cajasAbiertas(db: Db, fecha: string, idPersona: string): Promise<Fila[]> {
  const { permisos, superUsuario } = await leerCuentaDeAcceso(db, idPersona);
  const veTodas = superUsuario || permisos.has('CONTABILIDAD.DECLARACION.READ');
  return (await db.query(
    `SELECT x.id_cajero::text, ${nombreDe('p')} AS cajero, x.id_tienda::text, t.nombre AS tienda,
            (SELECT COALESCE(SUM(m.efectivo), 0)::numeric(14,2)::text FROM contabilidad.v_movimiento_caja m
              WHERE m.cajero = x.id_cajero AND m.id_tienda = x.id_tienda AND m.fecha = $1::date) AS efectivo
       FROM (SELECT cajero AS id_cajero, id_tienda FROM contabilidad.v_movimiento_caja WHERE fecha = $1::date AND ($3 OR cajero = $2::bigint)
             UNION
             SELECT $2::bigint, id_tienda FROM infraestructura.tienda WHERE $4 AND lower(COALESCE(estado_registro, 'activo')) = 'activo') x
       JOIN persona.persona p ON p.id_persona = x.id_cajero JOIN infraestructura.tienda t USING (id_tienda)
      WHERE NOT EXISTS (SELECT 1 FROM contabilidad.cierre_caja c WHERE c.id_cajero = x.id_cajero AND c.id_tienda = x.id_tienda
                           AND c.fecha = $1::date AND c.estado <> 'REABIERTO')
      ORDER BY x.id_cajero <> $2::bigint, 4, 2`,
    [fecha, idPersona, veTodas, permisos.has('CAJA.MI_CIERRE.CERRAR')],
  )) as Fila[];
}

/** De dónde sale el efectivo. Toma el turno de la caja: va al final, después de los demás bloqueos. */
export async function origenDelEfectivo(
  manager: EntityManager,
  idPersona: string,
  { caja, fuera_de_caja }: SalidaPedida,
  { importe, fecha }: { importe: string; fecha?: string },
): Promise<Origen> {
  const dia = fecha ?? (await hoyDe(manager));
  const motivo = typeof fuera_de_caja === 'string' ? fuera_de_caja.trim() : '';
  if (caja && motivo) {
    throw regla(
      'REGLA_NO_CUMPLIDA',
      'fuera_de_caja',
      'Elige la caja o escribe por qué no salió de una, no las dos cosas.',
    );
  }
  if (motivo) {
    if (motivo.length >= 3 && motivo.length <= 200) return { cajero: null, tienda: null, motivo };
    throw falta('fuera_de_caja', 'Escribe por qué no salió de una caja (de 3 a 200 letras).');
  }
  if (!caja) {
    const mensaje = `Son Bs ${importe} en efectivo: elige de qué caja salen, o escribe por qué no salieron de una.`;
    throw regla('ELIGE_LA_CAJA', 'caja', mensaje, undefined, {
      efectivo: importe,
      cajas: await cajasAbiertas(manager, dia, idPersona),
    });
  }
  const { id_cajero, id_tienda } = caja as Record<string, unknown>;
  const [cajero, tienda] = [String(id_cajero), String(id_tienda)];
  if (!ID.test(cajero) || !ID.test(tienda)) throw falta('caja', 'Elige la caja.');
  // Quien la esté cerrando termina antes, y lo que sigue ya la ve cerrada.
  await manager.query('SELECT contabilidad.fn_caja_turno($1, $2, $3::date, false)', [cajero, tienda, dia]);
  const abiertas = await cajasAbiertas(manager, dia, idPersona);
  if (abiertas.some((una) => una.id_cajero === cajero && una.id_tienda === tienda)) {
    return { cajero, tienda, motivo: null };
  }
  throw conflicto(
    'CAJA_NO_ABIERTA',
    'Esa caja no está abierta ese día. Elige otra o escribe por qué no salió de una.',
    {
      cajas: abiertas,
    },
  );
}
