import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { AlumnoCierreDto } from '../../agenda/dto/dictado.dto';
import { AlumnoDeCita, DeclaracionDeCita, HechoAgenda, RebajaResuelta, UnionCobro } from '../../agenda/union-cobro';
import { aCentavos } from '../../agenda/dominio/dinero';
import {
  anotarReferencia,
  bloquearAlumnos,
  conflicto,
  Db,
  devueltas,
  noEncontrado,
  regla,
  siguienteNumero,
  soltarReferencias,
} from '../cobros.comun';
import { Condiciones, cuadrarAlumno, LineaDeclarada } from '../dominio/cuadre';
import { ReservasService } from '../paquetes/reservas.service';

interface CitaDeclarada {
  id_tutor: string;
  /** El día en que empezó de verdad: puede ser el anterior si es a medianoche. */
  fecha: string;
  minutos: number;
  alumnos: Array<{
    id: string;
    precio: string;
    precio_si_falta: string;
    cargo: string | null;
    descuento: string | null;
    descuento_motivo: string | null;
    descuento_por: string | null;
    por_autorizar: string;
  }>;
}

interface Viva {
  id: string;
  numero: string;
  version: number;
  estado: string;
  fecha: string;
}

/**
 * Lo que el tutor declara al cerrar. Se llama desde la agenda y con su transacción: si algo no
 * cuadra, la clase tampoco se cierra. Aquí no se asienta nada; eso lo decide el contador.
 */
@Injectable()
export class DeclaracionesService extends UnionCobro {
  constructor(private readonly reservas: ReservasService) {
    super();
  }

  async registrar(manager: EntityManager, hecho: HechoAgenda): Promise<void> {
    const cita = await this.cita(manager, hecho.idCita);
    const lineas = this.lineas(hecho, cita);
    const previa = await this.viva(manager, hecho.idCita);
    if (previa && previa.estado !== 'OBSERVADA') {
      throw conflicto(
        'TRANSICION_NO_PERMITIDA',
        'Esta clase ya tiene su declaración. Se corrige si contabilidad la observa.',
      );
    }
    await bloquearAlumnos(
      manager,
      cita.alumnos.map(({ id }) => id),
    );
    const documento = (id: string) => ({ id, fecha: previa?.fecha ?? cita.fecha, idPersona: hecho.idPersona });
    if (previa) {
      await this.reservas.liberar(manager, documento(previa.id));
      await soltarReferencias(manager, previa.numero);
    }
    const { id, numero, version } = await this.guardar(manager, hecho, cita, previa);
    await this.guardarLineas(manager, id, version, lineas);
    for (const [index, { referencia_qr }] of lineas.entries()) {
      if (referencia_qr) await anotarReferencia(manager, referencia_qr, numero, index);
    }
    await this.reservas.reservar(
      manager,
      documento(id),
      lineas.map((linea, index) => ({ idEstudiante: linea.id_estudiante, minutos: linea.minutos_paquete, index })),
    );
  }

  async retirar(manager: EntityManager, idsCita: string[]): Promise<void> {
    const vivas = (await manager.query(
      `SELECT id_declaracion::text AS id, numero, estado, fecha::text AS fecha,
              COALESCE(id_usuario_modificacion, id_usuario_creador)::text AS persona
         FROM contabilidad.declaracion_cobro WHERE id_cita = ANY ($1::bigint[]) AND estado <> 'RETIRADA'
        ORDER BY id_declaracion FOR UPDATE`,
      [idsCita],
    )) as Array<{ id: string; numero: string; estado: string; fecha: string; persona: string }>;
    for (const { id, numero, estado, fecha, persona } of vivas) {
      if (estado === 'CONFIRMADA') {
        throw conflicto(
          'NO_SE_PUEDE_DESHACER',
          `No se puede deshacer: contabilidad ya confirmó el cargo (${numero}). Pídele que anule su asiento.`,
        );
      }
      await this.reservas.liberar(manager, { id, fecha, idPersona: persona });
      await soltarReferencias(manager, numero);
      await manager.query(
        `UPDATE contabilidad.declaracion_cobro
            SET estado = 'RETIRADA', observacion = NULL, efectivo_recibido = NULL, qr_recibido = NULL, contada_por = NULL
          WHERE id_declaracion = $1`,
        [id],
      );
    }
  }

  /** Otra versión con el mismo dinero: lo contado y las horas reservadas no cambian. */
  async resolverRebaja(manager: EntityManager, rebaja: RebajaResuelta): Promise<void> {
    const { idCita, idEstudiante, aprobada, idPersona, motivo } = rebaja;
    const viva = await this.viva(manager, idCita);
    if (!viva || viva.estado === 'CONFIRMADA') {
      throw conflicto('TRANSICION_NO_PERMITIDA', 'La declaración de esta clase ya no admite cambios en su rebaja.');
    }
    await manager.query(`SELECT set_config('cpa.rebaja', $1, true), set_config('cpa.motivo', $2, true)`, [
      aprobada ? 'REBAJA_APROBADA' : 'REBAJA_RECHAZADA',
      motivo ?? '',
    ]);
    await manager.query(
      `UPDATE contabilidad.declaracion_cobro SET version = version + 1, id_usuario_modificacion = $2 WHERE id_declaracion = $1`,
      [viva.id, idPersona],
    );
    await manager.query(`SELECT set_config('cpa.rebaja', '', true), set_config('cpa.motivo', '', true)`);
    await manager.query(
      `INSERT INTO contabilidad.declaracion_alumno
         (id_declaracion, version, id_estudiante, falta, precio, efectivo, qr, referencia_qr, minutos_paquete, valor_paquete,
          debe, descuento, descuento_motivo, descuento_por, por_autorizar)
       SELECT id_declaracion, version + 1, id_estudiante, falta, precio, efectivo, qr, referencia_qr, minutos_paquete, valor_paquete,
              debe + CASE WHEN suya AND NOT $4 THEN por_autorizar ELSE 0 END,
              descuento + CASE WHEN suya AND $4 THEN por_autorizar ELSE 0 END, descuento_motivo, descuento_por,
              CASE WHEN suya THEN 0 ELSE por_autorizar END
         FROM (SELECT *, id_estudiante = $3 AS suya FROM contabilidad.declaracion_alumno
                WHERE id_declaracion = $1 AND version = $2) a`,
      [viva.id, viva.version, idEstudiante, aprobada],
    );
  }

  async leer(db: Db, idsCita: string[]): Promise<Map<string, DeclaracionDeCita>> {
    if (!idsCita.length) return new Map();
    const filas = (await db.query(
      `SELECT d.id_cita::text, d.id_declaracion::text AS id, d.numero, d.version, d.observacion, d.estado, d.fecha::text AS fecha, n.numero AS numero_asiento
         FROM contabilidad.declaracion_cobro d LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
        WHERE d.id_cita = ANY ($1::bigint[]) AND d.estado <> 'RETIRADA'`,
      [idsCita],
    )) as Array<Viva & { id_cita: string; observacion: string | null; numero_asiento: string | null }>;
    return new Map(
      filas.map(({ id_cita, id, numero, version, observacion, estado, numero_asiento }) => [
        id_cita,
        { declaracion: { id, numero, version, observacion }, numero_asiento, observada: estado === 'OBSERVADA' },
      ]),
    );
  }

  saldos(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, number>> {
    return this.reservas.saldos(db, alumnos);
  }

  private lineas({ origen, alumnos }: HechoAgenda, cita: CitaDeclarada): LineaDeclarada[] {
    const condiciones = new Map(
      cita.alumnos.map((alumno): [string, Condiciones] => [
        alumno.id,
        {
          idEstudiante: alumno.id,
          precio: aCentavos(alumno.precio),
          precioSiFalta: aCentavos(alumno.cargo ?? alumno.precio_si_falta),
          descuento: aCentavos(alumno.descuento),
          descuentoMotivo: alumno.descuento_motivo,
          descuentoPor: alumno.descuento_por,
          porAutorizar: aCentavos(alumno.por_autorizar),
        },
      ]),
    );
    // Nadie vino o se canceló tarde: no se cobró nada en el momento y el cargo entero queda como deuda.
    const declarados: AlumnoCierreDto[] =
      alumnos ??
      cita.alumnos
        .filter(({ cargo }) => cargo !== null)
        .map(({ id, cargo }) => ({ id, falta: true, debe: cargo as string }));
    return declarados.map((declarado, index) => {
      const suyas = condiciones.get(declarado.id);
      if (!suyas) throw regla('REFERENCIA_INEXISTENTE', 'id', 'Ese alumno no está en la clase.', index);
      if (origen !== 'CLASE' && !declarado.falta) {
        throw regla('REGLA_NO_CUMPLIDA', 'falta', 'Esta clase no se dictó: todos figuran como falta.', index);
      }
      return cuadrarAlumno(declarado, suyas, cita.minutos, index);
    });
  }

  private async cita(db: Db, idCita: string): Promise<CitaDeclarada> {
    const [cita] = (await db.query(
      `SELECT c.id_tutor::text, COALESCE(k.hora_llegada, c.inicio)::date::text AS fecha,
              (EXTRACT(EPOCH FROM c.fin - c.inicio) / 60)::int AS minutos,
              (SELECT json_agg(json_build_object('id', e.id_estudiante::text, 'precio', e.precio::text,
                        'precio_si_falta', e.precio_si_falta::text, 'cargo', e.cargo::text, 'descuento', e.descuento_monto::text,
                        'descuento_motivo', e.descuento_motivo, 'descuento_por', e.descuento_por::text,
                        'por_autorizar', e.descuento_por_autorizar::text) ORDER BY e.id_cita_estudiante)
                 FROM servicios_educativos.cita_estudiante e WHERE e.id_cita = c.id_cita AND e.estado <> 'RETIRADO') AS alumnos
         FROM servicios_educativos.cita c LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = c.id_clase
        WHERE c.id_cita = $1`,
      [idCita],
    )) as CitaDeclarada[];
    if (!cita) throw noEncontrado('No se encontró la clase.');
    return cita;
  }

  private async viva(db: Db, idCita: string): Promise<Viva | undefined> {
    const [viva] = (await db.query(
      `SELECT id_declaracion::text AS id, numero, version, estado, fecha::text AS fecha FROM contabilidad.declaracion_cobro
        WHERE id_cita = $1 AND estado <> 'RETIRADA' FOR UPDATE`,
      [idCita],
    )) as Viva[];
    return viva;
  }

  /** Corregir conserva el número. Lo contado se borra: era sobre la versión anterior. */
  private async guardar(
    manager: EntityManager,
    { origen, idCita, idPersona, motivoEnLugar }: HechoAgenda,
    cita: CitaDeclarada,
    previa: Viva | undefined,
  ): Promise<Viva> {
    const devuelve = 'RETURNING id_declaracion::text AS id, numero, version, estado, fecha::text AS fecha';
    const guardada = previa
      ? await manager.query(
          `UPDATE contabilidad.declaracion_cobro
              SET estado = 'POR_CONFIRMAR', version = version + 1, origen = $4, declarada_por = $2, declarada_motivo = $3, observacion = NULL,
                  efectivo_recibido = NULL, qr_recibido = NULL, contada_por = NULL, id_usuario_modificacion = $2
            WHERE id_declaracion = $1 ${devuelve}`,
          [previa.id, idPersona, motivoEnLugar, origen],
        )
      : await manager.query(
          `INSERT INTO contabilidad.declaracion_cobro
             (numero, id_cita, id_tutor, origen, fecha, declarada_por, declarada_motivo, id_usuario_creador)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $6) ${devuelve}`,
          [
            await siguienteNumero(manager, 'DC', cita.fecha),
            idCita,
            cita.id_tutor,
            origen,
            cita.fecha,
            idPersona,
            motivoEnLugar,
          ],
        );
    return devueltas<Viva>(guardada)[0];
  }

  private async guardarLineas(manager: EntityManager, id: string, version: number, lineas: LineaDeclarada[]) {
    await manager.query(
      `INSERT INTO contabilidad.declaracion_alumno
         (id_declaracion, version, id_estudiante, falta, precio, efectivo, qr, referencia_qr, minutos_paquete, valor_paquete,
          debe, descuento, descuento_motivo, descuento_por, por_autorizar)
       SELECT $1, $2, x.id_estudiante, x.falta, x.precio, x.efectivo, x.qr, x.referencia_qr, x.minutos_paquete, x.valor_paquete,
              x.debe, x.descuento, x.descuento_motivo, x.descuento_por, x.por_autorizar
         FROM jsonb_to_recordset($3::jsonb) AS x(id_estudiante bigint, falta boolean, precio numeric, efectivo numeric, qr numeric,
           referencia_qr text, minutos_paquete int, valor_paquete numeric, debe numeric, descuento numeric, descuento_motivo text, descuento_por bigint,
           por_autorizar numeric)`,
      [id, version, JSON.stringify(lineas)],
    );
  }
}
