import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { toMoneyNumber, toOptionalPositiveInt } from '../../../common/utils/accounting.util';
import { horarioDe } from './venta-clase.repository';
import { VentaClaseItem } from './venta-clase.types';

/** Turno de un alumno: su saldo de paquete y sus clases cobradas. La base usa la misma clave (042 y 044). */
const BLOQUEO_ALUMNO = 3702;

/** Cuentas auxiliares de cada estudiante: por cobrar y paquetes pagados por anticipado. */
@Injectable()
export class CuentasEstudianteService {
  async resolver(
    manager: EntityManager,
    idEstudiante: number | undefined,
    entidadTipo: 'ESTUDIANTE_CXC' | 'ESTUDIANTE_PAQUETE_DIFERIDO',
    label: string,
  ): Promise<number> {
    if (!idEstudiante) {
      throw new BadRequestException('Elige al alumno: la cuenta por cobrar y el paquete van a su nombre.');
    }

    await this.ensureStudentAccountingAccounts(manager, idEstudiante);

    const rows = (await manager.query(
      `SELECT ca.id_cuenta
         FROM contabilidad.cuenta_asignacion ca
         JOIN contabilidad.cuenta c ON c.id_cuenta = ca.id_cuenta
        WHERE ca.entidad_tipo = $1
          AND ca.id_persona_estudiante = $2
          AND COALESCE(ca.estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
          AND COALESCE(c.estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
          AND (ca.vigente_hasta IS NULL OR ca.vigente_hasta >= CURRENT_DATE)
        ORDER BY ca.prioridad ASC, ca.id_cuenta_asignacion ASC
        LIMIT 1`,
      [entidadTipo, idEstudiante],
    )) as Array<{ id_cuenta: unknown }>;

    const resolved = toOptionalPositiveInt(rows[0]?.id_cuenta);
    if (!resolved) {
      throw new BadRequestException(`No se encontró la ${label}.`);
    }
    return resolved;
  }

  /**
   * Bloquea lo que un lote va a compartir con otros, siempre en el mismo orden: primero el
   * turno de la agenda, después las clases y al final los alumnos. Sin esto, dos lotes con las
   * mismas filas en distinto orden se esperan mutuamente.
   */
  async prepararLote(manager: EntityManager, filas: VentaClaseItem[]): Promise<void> {
    await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
    const numeros = (valores: Array<number | undefined>) => [
      ...new Set(valores.filter((v): v is number => Boolean(v))),
    ];
    const porCrear = filas.filter(
      (f) => !f.idClasePorHora && f.idEstudiante && f.idTutor && f.horaIngreso && f.horaSalida,
    );
    const horarios = porCrear.map(horarioDe);
    const clases = (await manager.query(
      `SELECT id_clase, id_estudiante FROM servicios_educativos.clase_por_hora
        WHERE id_clase = ANY($1::bigint[]) OR id_clase IN (
          SELECT c.id_clase FROM unnest($2::int[], $3::int[], $4::timestamp[], $5::timestamp[]) AS f (alumno, tutor, inicio, fin)
            JOIN servicios_educativos.clase_por_hora c
              ON c.id_estudiante = f.alumno AND c.id_tutor = f.tutor AND c.hora_llegada = f.inicio AND c.hora_salida = f.fin)
        ORDER BY id_clase FOR NO KEY UPDATE`,
      [
        numeros(filas.map((fila) => fila.idClasePorHora)),
        porCrear.map((fila) => fila.idEstudiante),
        porCrear.map((fila) => fila.idTutor),
        horarios.map(([inicio]) => inicio),
        horarios.map(([, fin]) => fin),
      ],
    )) as Array<{ id_clase: unknown; id_estudiante: unknown }>;
    const alumnoDe = new Map(clases.map((clase) => [Number(clase.id_clase), Number(clase.id_estudiante)]));
    const alumnos = numeros(filas.map((fila) => fila.idEstudiante ?? alumnoDe.get(fila.idClasePorHora ?? 0)));
    await manager.query(
      `SELECT pg_advisory_xact_lock($1, id) FROM (SELECT unnest($2::int[]) AS id ORDER BY 1) alumnos`,
      [BLOQUEO_ALUMNO, alumnos],
    );
  }

  private async ensureStudentAccountingAccounts(
    manager: EntityManager,
    idEstudiante: number,
    authUserId?: string,
  ): Promise<void> {
    const estudianteRows = (await manager.query(
      `SELECT pe.id_persona,
              COALESCE(NULLIF(TRIM(CONCAT_WS(' ', p.nombres, p.apellidos)), ''), 'Estudiante ' || pe.id_persona::text) AS nombre_completo
         FROM persona.persona_estudiante pe
         LEFT JOIN persona.persona p ON p.id_persona = pe.id_persona
        WHERE pe.id_persona = $1
        LIMIT 1`,
      [idEstudiante],
    )) as Array<{ id_persona: unknown; nombre_completo: unknown }>;

    if (!estudianteRows[0]) {
      throw new BadRequestException('El alumno elegido no existe. Vuelve a seleccionarlo.');
    }

    const nombre = String(estudianteRows[0].nombre_completo || `Estudiante ${idEstudiante}`).slice(0, 120);
    const idCuentaCxc = await this.ensureCuentaByGroupCode(
      manager,
      '1.1.02.01',
      `1.1.02.01.E${idEstudiante}`,
      `CxC estudiante ${idEstudiante} - ${nombre}`,
      authUserId,
    );
    await this.ensureCuentaAsignacion(
      manager,
      'ESTUDIANTE_CXC',
      idCuentaCxc,
      { id_persona_estudiante: idEstudiante },
      authUserId,
    );

    const idCuentaPaquete = await this.ensureCuentaByGroupCode(
      manager,
      '2.1.06',
      `2.1.06.E${idEstudiante}`,
      `Paquetes cobrados por anticipado estudiante ${idEstudiante} - ${nombre}`,
      authUserId,
    );
    await this.ensureCuentaAsignacion(
      manager,
      'ESTUDIANTE_PAQUETE_DIFERIDO',
      idCuentaPaquete,
      { id_persona_estudiante: idEstudiante },
      authUserId,
    );
  }

  private async ensureCuentaByGroupCode(
    manager: EntityManager,
    codigoGrupo: string,
    codigoCuenta: string,
    nombreCuenta: string,
    authUserId?: string,
  ): Promise<number> {
    const existing = (await manager.query(`SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = $1 LIMIT 1`, [
      codigoCuenta,
    ])) as Array<{
      id_cuenta: unknown;
    }>;
    const existingId = toOptionalPositiveInt(existing[0]?.id_cuenta);
    if (existingId) return existingId;

    const groupRows = (await manager.query(
      `SELECT id_grupo_cuenta FROM contabilidad.grupo_cuenta WHERE codigo = $1 LIMIT 1`,
      [codigoGrupo],
    )) as Array<{
      id_grupo_cuenta: unknown;
    }>;
    const idGrupo = toOptionalPositiveInt(groupRows[0]?.id_grupo_cuenta);
    if (!idGrupo) throw new BadRequestException(`Falta el grupo contable ${codigoGrupo}. Avisa a contabilidad.`);

    const rows = (await manager.query(
      `INSERT INTO contabilidad.cuenta (codigo, nombre_cuenta, id_grupo_cuenta, estado_registro, id_usuario_creador)
       VALUES ($1, $2, $3, 'Activo', $4)
       ON CONFLICT (codigo) DO UPDATE SET nombre_cuenta = EXCLUDED.nombre_cuenta
       RETURNING id_cuenta`,
      [codigoCuenta, nombreCuenta.slice(0, 180), idGrupo, authUserId || null],
    )) as Array<{ id_cuenta: unknown }>;
    return Number(rows[0].id_cuenta);
  }

  private async ensureCuentaAsignacion(
    manager: EntityManager,
    entidadTipo: string,
    idCuenta: number,
    ids: { id_persona_estudiante?: number; id_persona_tutor?: number },
    authUserId?: string,
  ): Promise<void> {
    const existing = (await manager.query(
      `SELECT id_cuenta_asignacion
         FROM contabilidad.cuenta_asignacion
        WHERE entidad_tipo = $1
          AND COALESCE(id_persona_estudiante, -1) = COALESCE($2::bigint, -1)
          AND COALESCE(id_persona_tutor, -1) = COALESCE($3::bigint, -1)
          AND COALESCE(estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
        LIMIT 1`,
      [entidadTipo, ids.id_persona_estudiante || null, ids.id_persona_tutor || null],
    )) as Array<{ id_cuenta_asignacion: unknown }>;
    if (existing[0]) return;

    // DO NOTHING y no un catch: un error dentro de la transacción la deja inservible.
    await manager.query(
      `INSERT INTO contabilidad.cuenta_asignacion
        (entidad_tipo, id_persona_estudiante, id_persona_tutor, id_cuenta, prioridad, vigente_desde, estado_registro, id_usuario_creador)
       VALUES ($1, $2, $3, $4, 1, CURRENT_DATE, 'Activo', $5)
       ON CONFLICT DO NOTHING`,
      [entidadTipo, ids.id_persona_estudiante || null, ids.id_persona_tutor || null, idCuenta, authUserId || null],
    );
  }

  /**
   * Un paquete solo se consume hasta lo que el propio alumno pagó por adelantado, que es
   * el saldo acreedor de su cuenta. El bloqueo por alumno evita que dos clases
   * simultáneas gasten el mismo saldo. La compra y el control por horas y vencimiento
   * llegan con el módulo de paquetes.
   */
  async exigirSaldoPaquete(manager: EntityManager, idEstudiante: number, idCuenta: number, monto: number) {
    await manager.query(`SELECT pg_advisory_xact_lock($1, $2)`, [BLOQUEO_ALUMNO, idEstudiante]);
    const [fila] = (await manager.query(
      `SELECT COALESCE(SUM(haber - debe), 0) AS saldo FROM contabilidad.v_movimiento_contable WHERE id_cuenta = $1`,
      [idCuenta],
    )) as Array<{ saldo: unknown }>;
    const saldo = Math.max(toMoneyNumber(fila?.saldo), 0);
    if (monto > saldo) {
      throw new ErrorNegocio(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `El alumno no tiene saldo de paquete suficiente: disponible Bs ${saldo.toFixed(2)}, solicitado Bs ${monto.toFixed(2)}. ` +
          'Cobra la diferencia en efectivo o QR, o déjala por cobrar.',
        { code: 'SALDO_PAQUETE_INSUFICIENTE', field: 'monto_paquete' },
      );
    }
  }
}
