import { HttpException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { detalleDeError, ErrorNegocio } from '../../../common/errors/error-negocio';
import { aCentavos } from '../../agenda/dominio/dinero';
import { bloquearAlumnos, conflicto, Db, exigirId, hoyDe, noEncontrado, siguienteNumero } from '../cobros.comun';
import { guardarLineas } from '../declaraciones/guardar-lineas';
import { otraVersion } from '../declaraciones/otra-version';
import { exigirSaldoAFavor } from '../deudas/saldo-a-favor';
import { cuadrarAlumno, LineaDeclarada } from '../dominio/cuadre';
import { cobrarMatriculaEnCaja, corregirEnCaja, deshacerEnCaja } from '../paquetes/caja-paquetes';
import type { SalidaPedida } from '../paquetes/salida-de-caja';
import { soltarQrAnulado } from '../pagos-qr/qr-a-favor';
import { asignarQr } from '../pagos-qr/reparto-qr';

/** Cómo paga quien se matricula. Importes con dos decimales, como texto. */
export interface PagoMatricula {
  efectivo?: string;
  qr?: string;
  referencia_qr: string | null;
  qr_total: string | null;
  saldo_a_favor?: string;
  debe?: string;
  queda_a_favor?: string;
}

/** Lo acordado, en centavos. La rebaja incluye lo que está por autorizar. */
export interface MatriculaACobrar {
  id: string;
  idEstudiante: string;
  precio: number;
  rebaja: number;
  porAutorizar: number;
  motivo: string | null;
  rebajadaPor: string | null;
}

export interface CobroVivo {
  id: string;
  numero: string;
  version: number;
  version_fila: number;
  estado: 'POR_CONFIRMAR' | 'OBSERVADA' | 'CONFIRMADA';
  fecha: string;
}

/**
 * El dinero de una matrícula, por el mismo circuito que el de una clase: aquí solo se declara. Quien
 * llama ya tiene el turno de la agenda y la matrícula bloqueada.
 */
@Injectable()
export class CobroMatriculaService {
  constructor(private readonly dataSource: DataSource) {}

  async vivo(db: Db, idInscripcion: string): Promise<CobroVivo | undefined> {
    const [vivo] = (await db.query(
      `SELECT id_declaracion::text AS id, numero, version, version_registro AS version_fila, estado, fecha::text
         FROM contabilidad.declaracion_cobro WHERE id_inscripcion = $1 AND estado <> 'RETIRADA' FOR UPDATE`,
      [idInscripcion],
    )) as CobroVivo[];
    return vivo;
  }

  async matriculaDe(idDeclaracion: string): Promise<string> {
    const [fila] = (await this.dataSource.query(
      `SELECT id_inscripcion::text AS id FROM contabilidad.declaracion_cobro WHERE id_declaracion = $1 AND id_inscripcion IS NOT NULL`,
      [exigirId(idDeclaracion, 'No se encontró el cobro.')],
    )) as Array<{ id: string }>;
    if (!fila) throw noEncontrado('Ese cobro no es de una matrícula.');
    return fila.id;
  }

  /** `idTienda`: la caja de quien cobra. Sin ella, entrega el dinero a contabilidad. */
  async cobrar(
    manager: EntityManager,
    idPersona: string,
    matricula: MatriculaACobrar,
    pago: PagoMatricula,
    idTienda: number | null,
  ): Promise<string> {
    const fecha = await hoyDe(manager);
    await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fecha]);
    await bloquearAlumnos(manager, [matricula.idEstudiante]);
    const linea = await this.cuadrar(manager, matricula, pago, fecha, null);
    const numero = await siguienteNumero(manager, 'DC', fecha);
    const [{ id }] = (await manager.query(
      `INSERT INTO contabilidad.declaracion_cobro (numero, id_inscripcion, origen, fecha, declarada_por, id_tienda, id_usuario_creador)
       VALUES ($1, $2, 'MATRICULA', $3, $4, $5, $4) RETURNING id_declaracion::text AS id`,
      [numero, matricula.id, fecha, idPersona, idTienda],
    )) as Array<{ id: string }>;
    await guardarLineas(manager, id, 1, [linea]);
    await this.asignarQr(manager, numero, idPersona, linea, pago);
    await cobrarMatriculaEnCaja(manager, id, fecha, idPersona);
    return numero;
  }

  /** Solo lo que contabilidad observó. El dinero sigue en la caja de quien lo recibió. */
  async corregir(
    manager: EntityManager,
    idPersona: string,
    cobro: CobroVivo,
    matricula: MatriculaACobrar,
    pago: PagoMatricula,
    motivo: string | null,
  ): Promise<void> {
    if (cobro.estado !== 'OBSERVADA') {
      throw conflicto('TRANSICION_NO_PERMITIDA', `El cobro ${cobro.numero} no está observado: no hay qué corregir.`);
    }
    await bloquearAlumnos(manager, [matricula.idEstudiante]);
    const linea = await this.cuadrar(manager, matricula, pago, cobro.fecha, cobro.id);
    const [antes] = (await manager.query(
      `SELECT efectivo::text, qr::text FROM contabilidad.declaracion_alumno WHERE id_declaracion = $1 AND version = $2`,
      [cobro.id, cobro.version],
    )) as Array<{ efectivo: string; qr: string }>;
    const hoy = await hoyDe(manager);
    const cambia = antes.efectivo !== linea.efectivo || antes.qr !== linea.qr;
    await manager.query(
      `UPDATE contabilidad.declaracion_cobro
          SET estado = 'POR_CONFIRMAR', version = version + 1, declarada_por = $2, declarada_motivo = $3, observacion = NULL,
              efectivo_recibido = NULL, qr_recibido = NULL, contada_por = NULL, id_usuario_modificacion = $2
        WHERE id_declaracion = $1`,
      [cobro.id, idPersona, motivo],
    );
    await guardarLineas(manager, cobro.id, cobro.version + 1, [linea]);
    await this.asignarQr(manager, cobro.numero, idPersona, linea, pago);
    if (cambia) await corregirEnCaja(manager, cobro.id, { fecha: hoy, idPersona }, 'id_declaracion');
  }

  /** Aprobado es descuento; rechazado, deuda del alumno. */
  async resolverRebaja(
    manager: EntityManager,
    cobro: CobroVivo,
    decision: { idEstudiante: string; aprobada: boolean; idPersona: string; motivo: string | null },
  ): Promise<void> {
    const { idEstudiante, aprobada, idPersona, motivo } = decision;
    await otraVersion(
      manager,
      cobro,
      { idEstudiante, de: 'por_autorizar', a: aprobada ? 'descuento' : 'debe' },
      { tipo: aprobada ? 'REBAJA_APROBADA' : 'REBAJA_RECHAZADA', motivo: motivo ?? '', idPersona },
    );
  }

  /** Conserva su número. Suelta el pago por QR y devuelve lo que había entrado en una caja. */
  async retirar(
    manager: EntityManager,
    cobro: Pick<CobroVivo, 'id' | 'numero'>,
    idPersona: string,
    salida?: SalidaPedida,
  ): Promise<void> {
    await manager.query(
      `UPDATE contabilidad.declaracion_cobro
          SET estado = 'RETIRADA', observacion = NULL, efectivo_recibido = NULL, qr_recibido = NULL, contada_por = NULL,
              id_usuario_modificacion = $2 WHERE id_declaracion = $1`,
      [cobro.id, idPersona],
    );
    await deshacerEnCaja(manager, cobro.id, { fecha: await hoyDe(manager), idPersona, salida }, 'id_declaracion');
    await soltarQrAnulado(manager, cobro.numero, idPersona, salida);
  }

  /** Con las reglas de una clase: suma exacta, y ni la deuda ni lo que sobra se deducen solos. */
  private async cuadrar(
    manager: EntityManager,
    matricula: MatriculaACobrar,
    { referencia_qr, ...importes }: PagoMatricula,
    fecha: string,
    idDeclaracion: string | null,
  ): Promise<LineaDeclarada> {
    const { idEstudiante, precio, rebaja, porAutorizar, motivo, rebajadaPor } = matricula;
    return conCampo(async () => {
      const linea = cuadrarAlumno(
        { id: idEstudiante, falta: false, referencia_qr, ...importes },
        {
          ...{ idEstudiante, precio, precioSiFalta: precio, descuento: rebaja, porAutorizar },
          ...{ descuentoMotivo: motivo, descuentoPor: rebajadaPor },
        },
        1,
        0,
      );
      await exigirSaldoAFavor(manager, { idEstudiante, fecha, idDeclaracion }, aCentavos(linea.saldo_a_favor));
      return linea;
    });
  }

  private asignarQr(
    manager: EntityManager,
    numero: string,
    idPersona: string,
    { qr, referencia_qr }: LineaDeclarada,
    { qr_total: total }: PagoMatricula,
  ): Promise<void> {
    const parte = { referencia: referencia_qr ?? '', importe: aCentavos(qr), total };
    return conCampo(() => asignarQr(manager, numero, idPersona, [parte]));
  }
}

/** La pantalla de matrícula tiene un solo alumno: el error se muestra en `cobro.efectivo`, no en una lista. */
export async function conCampo<T>(trabajo: () => Promise<T>): Promise<T> {
  try {
    return await trabajo();
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    const { code, field, fields: _campos, index: _indice, ...datos } = detalleDeError(error, error.getStatus());
    const campo = !field || field === 'alumnos' ? 'cobro' : `cobro.${field}`;
    throw new ErrorNegocio(error.getStatus(), error.message, { code, field: campo, datos });
  }
}
