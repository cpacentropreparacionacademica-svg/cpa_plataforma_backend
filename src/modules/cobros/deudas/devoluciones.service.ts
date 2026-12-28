import { Injectable } from '@nestjs/common';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import {
  bloquearAlumnos,
  Db,
  exigirClave,
  exigirId,
  falta,
  fechaDeDocumento,
  Fila,
  noEncontrado,
  nombreDe,
  numerarAsientos,
  separacion,
  siguienteNumero,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import { exigirSinRepetir } from '../posible-repetido';
import { origenDelEfectivo } from '../paquetes/salida-de-caja';
import type { DevolverSaldoDto } from './deudas.dto';
import { conPartidas, elegirSaldoAFavor, exigirSaldoAFavor } from './saldo-a-favor';

/** Entregar en efectivo lo que un alumno tenía a favor. Baja lo que el centro le debe, no el ingreso. */
@Injectable()
export class DevolucionesService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asientos: AsientoService,
    private readonly cuentas: CuentasCobrosService,
  ) {}

  devolver(idPersona: string, idEstudiante: string, cuerpo: DevolverSaldoDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const que = 'No se encontró al alumno.';
    exigirId(idEstudiante, que);
    if (idEstudiante === idPersona) throw separacion('Es tu propio saldo: tiene que devolverlo otra persona.');
    return this.idempotencia.ejecutar('saldo.devolver', solicitud, { idEstudiante, ...cuerpo }, async (manager) => {
      const importe = aCentavos(cuerpo.importe);
      if (!importe) throw falta('importe', 'Indica cuánto se le devuelve.');
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
      const alumno = (await manager.query(`SELECT 1 FROM persona.persona_estudiante WHERE id_persona = $1`, [
        idEstudiante,
      ])) as unknown[];
      if (!alumno.length) throw noEncontrado(que);
      await bloquearAlumnos(manager, [idEstudiante]);
      await exigirSinRepetir(manager, 'DEVOLUCION', cuerpo.es_otra, [idEstudiante, fecha, aImporte(importe)]);
      // Lo apartado para una clase sin confirmar no se devuelve.
      await exigirSaldoAFavor(manager, { idEstudiante, fecha }, importe);
      const saldo = await elegirSaldoAFavor(manager, idEstudiante, fecha, importe);
      const pasivo = importe - saldo.enDeuda;
      const numero = await siguienteNumero(manager, 'DV', fecha);
      const movimientos: Array<{ id_cuenta: number; debe: number; haber: number }> = [];
      for (const [tipo, parte] of [
        ['SALDO_A_FAVOR', pasivo],
        ['SALDO_EN_DEUDA', saldo.enDeuda],
      ] as const) {
        if (!parte) continue;
        movimientos.push({
          id_cuenta: await this.cuentas.de(manager, tipo, idEstudiante),
          debe: parte / 100,
          haber: 0,
        });
      }
      movimientos.push({ id_cuenta: await this.cuentas.operativa(manager, 'CAJA'), debe: 0, haber: importe / 100 });
      const { transaccion } = await conPartidas(manager, saldo, () =>
        this.asientos.crear(
          manager,
          {
            tipo_transaccion: 'GENERAL',
            sub_tipo_transaccion: 'DEVOLUCION_SALDO',
            fecha_transaccion: fecha,
            glosa: `${numero} · Devolución de saldo a favor`,
            id_cliente: idEstudiante,
          },
          movimientos,
          idPersona,
        ),
      );
      const origen = await origenDelEfectivo(manager, idPersona, cuerpo, { importe: aImporte(importe), fecha });
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.devolucion_saldo (numero, id_estudiante, fecha, importe, motivo, id_transaccion, id_usuario_creador, motivo_sin_caja)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id_devolucion::text AS id`,
        [
          numero,
          idEstudiante,
          fecha,
          aImporte(importe),
          cuerpo.motivo,
          transaccion.id_transaccion,
          idPersona,
          origen.motivo,
        ],
      )) as Array<{ id: string }>;
      if (origen.cajero) {
        await manager.query(
          `INSERT INTO contabilidad.caja_salida (id_transaccion, id_cajero, id_tienda, importe) VALUES ($1, $2, $3, $4)`,
          [transaccion.id_transaccion, origen.cajero, origen.tienda, aImporte(importe)],
        );
      }
      await numerarAsientos(manager);
      return this.una(manager, id);
    });
  }

  async una(db: Db, id: string) {
    const que = 'No se encontró la devolución.';
    const [devolucion] = (await db.query(
      `SELECT v.id_devolucion::text AS id, v.numero, json_build_object('id', v.id_estudiante::text, 'nombre', ${nombreDe('p')}) AS alumno,
              v.fecha::text, v.importe::text, v.motivo, ${nombreDe('q')} AS por, n.numero AS numero_asiento, v.id_transaccion::text AS id_asiento,
              CASE WHEN s.id_cajero IS NOT NULL THEN json_build_object('id_cajero', s.id_cajero::text, 'cajero', ${nombreDe('k')},
                'id_tienda', s.id_tienda::text, 'tienda', t.nombre) END AS caja, v.motivo_sin_caja AS fuera_de_caja,
              EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = v.id_transaccion) AS anulada
         FROM contabilidad.devolucion_saldo v JOIN persona.persona p ON p.id_persona = v.id_estudiante
         LEFT JOIN persona.persona q ON q.id_persona = v.id_usuario_creador
         LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
         LEFT JOIN contabilidad.caja_salida s ON s.id_transaccion = v.id_transaccion
         LEFT JOIN persona.persona k ON k.id_persona = s.id_cajero LEFT JOIN infraestructura.tienda t ON t.id_tienda = s.id_tienda
        WHERE v.id_devolucion = $1`,
      [exigirId(id, que)],
    )) as Array<Fila & { alumno: { id: string }; id_asiento: string }>;
    if (!devolucion) throw noEncontrado(que);
    return devolucion;
  }
}
