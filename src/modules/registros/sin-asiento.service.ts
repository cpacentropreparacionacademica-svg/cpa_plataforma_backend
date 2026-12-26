import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';
import { CuentasDeudaService, tipoDeDeuda } from './cuentas-deuda.service';
import { DineroService, Linea } from './dinero.service';
import { Cuerpo } from './dominio/cuerpo';
import { centavos } from './dominio/importe';
import { Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;
const ORIGENES = ['LOTE', 'MOVIMIENTO', 'DEUDA', 'CUOTA'] as const;
type Origen = (typeof ORIGENES)[number];
const TABLA: Record<Origen, string> = {
  LOTE: 'inventario.bien_lote WHERE id_lote',
  MOVIMIENTO: 'inventario.movimiento_detalle WHERE id_movimiento',
  DEUDA: 'deuda.deuda WHERE id_deuda',
  CUOTA: 'deuda.pago WHERE id_pago',
};
interface Decision {
  contabilizar: boolean;
  /** Cuenta contra la que se contabiliza. */
  contra: number | null;
  nota: string;
  fecha: string | null;
}

/** Lo que se registró antes de que tuviera asiento. El sistema lo lista; decide el contador. */
@Injectable()
export class SinAsientoService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
    private readonly dinero: DineroService,
    private readonly cuentas: CuentasDeudaService,
  ) {}

  async listar(query: Fila) {
    const { limit, offset } = leerPaginacion(query);
    const origen = ORIGENES.find((valor) => valor === query.origen) ?? null;
    const [resumen, data] = (await Promise.all([
      this.dataSource.query(
        `SELECT origen, sentido, count(*)::int AS cuantos, sum(importe) AS importe FROM contabilidad.v_movimiento_sin_asiento
          GROUP BY 1, 2 ORDER BY 1, 2`,
      ),
      this.dataSource.query(
        `SELECT v.origen, v.id_origen::text AS id_origen, v.fecha, v.detalle, v.titular, abs(v.cantidad)::float8 AS cantidad,
                v.importe::float8 AS importe, v.sentido,
                COALESCE(v.fecha <= (SELECT max(fecha) FROM contabilidad.v_apertura_vigente), false) AS antes_de_apertura
           FROM contabilidad.v_movimiento_sin_asiento v WHERE $1::text IS NULL OR v.origen = $1
          ORDER BY v.fecha, v.origen, v.id_origen LIMIT ${limit} OFFSET ${offset}`,
        [origen],
      ),
    ])) as [Fila[], Fila[]];
    const total = resumen
      .filter((fila) => !origen || fila.origen === origen)
      .reduce((suma, fila) => suma + Number(fila.cuantos), 0);
    return {
      success: true,
      message: 'Registros sin asiento.',
      data,
      total,
      limit,
      offset,
      resumen: resumen.map((fila) => ({ ...fila, importe: Number(fila.importe) })),
    };
  }

  /** La misma decisión para uno o varios registros. Cada uno queda con su documento y, si toca, su asiento. */
  async decidir(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('sin-asiento', datos, solicitud, async (tarea, cuerpo) => {
      const elegidos = cuerpo.lista('registros', 100);
      if (!elegidos.length) cuerpo.falta('registros', 'Elige al menos un registro.');
      const contabilizar =
        cuerpo.opcionObligatoria('decision', ['YA_REGISTRADO', 'CONTABILIZAR'], 'Elige qué hacer.') === 'CONTABILIZAR';
      const nota = cuerpo.textoObligatorio('nota', 300, 'Escribe por qué.');
      if (nota.length < 3) throw cuerpo.error('nota', 'Explica un poco más.', 'DATO_INVALIDO', HttpStatus.BAD_REQUEST);
      const decision = {
        contabilizar,
        nota,
        contra: contabilizar ? await this.cuentaElegida(tarea, cuerpo) : null,
        fecha: cuerpo.fecha('fecha') ? await this.dinero.fecha(tarea, cuerpo, 'fecha') : null,
      };
      const numeros: string[] = [];
      for (const elegido of elegidos) numeros.push(await this.decidirUno(tarea, cuerpo, elegido, decision));
      return { numeros };
    });
    return { success: true, message: `${data.numeros.length} registro(s) revisados.`, data };
  }

  private async decidirUno(tarea: Tarea, cuerpo: Cuerpo, elegido: Cuerpo, decision: Decision): Promise<string> {
    const { manager, actor } = tarea;
    const origen = elegido.opcionObligatoria('origen', ORIGENES, 'Falta el tipo de registro.');
    const id = elegido.idObligatorio('id_origen', 'Falta el registro.');
    await this.bloquear(tarea, origen, id);
    const [registro] = (await manager.query(
      'SELECT * FROM contabilidad.v_movimiento_sin_asiento WHERE origen = $1 AND id_origen = $2',
      [origen, id],
    )) as Fila[];
    if (!registro)
      throw elegido.error(
        'id_origen',
        'Ese registro ya fue revisado o cambió. Actualiza la lista.',
        'YA_REVISADO',
        CONFLICT,
      );

    const deuda = origen === 'DEUDA' ? await this.cuentas.de(manager, tipoDeDeuda(cuerpo)) : null;
    if (origen === 'CUOTA') await this.exigirDeudaRevisada(tarea, elegido, id);
    const fecha =
      decision.fecha ?? (decision.contabilizar ? await this.fechaPropia(tarea, cuerpo, registro) : hoyLaPaz());
    if (decision.contabilizar && fecha < String(registro.fecha))
      throw cuerpo.error(
        'fecha',
        'El asiento no puede ser anterior al registro.',
        'FECHA_INVALIDA',
        UNPROCESSABLE_ENTITY,
      );
    const numero = await this.dinero.numero(manager, 'RG', fecha);
    const asiento = decision.contabilizar
      ? await this.dinero.contabilizar(tarea, {
          tipo: origen === 'DEUDA' || origen === 'CUOTA' ? 'DEUDA' : 'BIEN',
          subTipo: 'REGULARIZACION',
          fecha,
          glosa: `Revisión ${numero}: ${String(registro.detalle)}. ${decision.nota}`,
          lineas: await this.lineas(tarea, origen, id, registro, Number(decision.contra), deuda?.pasivo),
        })
      : null;
    await manager.query(
      `INSERT INTO contabilidad.regularizacion (numero, origen, id_origen, decision, fecha, importe, id_cuenta, nota, id_transaccion, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        numero,
        origen,
        id,
        decision.contabilizar ? 'CONTABILIZAR' : 'YA_REGISTRADO',
        fecha,
        registro.importe,
        decision.contra,
        decision.nota,
        asiento,
        actor ?? null,
      ],
    );
    if (deuda)
      await manager.query(
        `UPDATE deuda.deuda SET motivo = 'REGULARIZADA', id_cuenta_pasivo = $2, id_cuenta_amortizacion = $3 WHERE id_deuda = $1`,
        [id, deuda.pasivo, deuda.amortizacion],
      );
    return numero;
  }

  private async lineas(
    { manager }: Tarea,
    origen: Origen,
    id: string,
    registro: Fila,
    contra: number,
    pasivo?: number,
  ): Promise<Linea[]> {
    const total = centavos(registro.importe);
    if (origen === 'DEUDA')
      return [
        { cuenta: contra, debe: total },
        { cuenta: Number(pasivo), haber: total },
      ];
    if (origen === 'CUOTA') {
      const [cuota] = (await manager.query(
        `SELECT d.id_cuenta_amortizacion, p.capital_amortizado AS capital, p.interes_pagado AS interes,
                COALESCE(p.seguro_desgravamen_pagado, 0) + COALESCE(p.otros_recargos_pagados, 0) AS cargos
           FROM deuda.pago p JOIN deuda.deuda d USING (id_deuda) WHERE p.id_pago = $1`,
        [id],
      )) as Fila[];
      const partes = {
        capital: centavos(cuota.capital),
        interes: centavos(cuota.interes),
        cargos: centavos(cuota.cargos),
      };
      return [
        ...(await this.cuentas.lineasDeCuota(manager, Number(cuota.id_cuenta_amortizacion), partes)),
        { cuenta: contra, haber: total },
      ];
    }
    const [{ propia }] = (await manager.query(
      `SELECT b.id_cuenta_existencias AS propia FROM contabilidad.v_valor_existencias v JOIN inventario.bien b USING (id_bien)
        WHERE v.origen = $1 AND v.id_origen = $2`,
      [origen, id],
    )) as Fila[];
    const existencias = Number(propia) || (await this.dinero.cuenta(manager, 'EXISTENCIAS_PRODUCTO_TIENDA'));
    return registro.sentido === 'ENTRA'
      ? [
          { cuenta: existencias, debe: total },
          { cuenta: contra, haber: total },
        ]
      : [
          { cuenta: contra, debe: total },
          { cuenta: existencias, haber: total },
        ];
  }

  private async bloquear({ manager }: Tarea, origen: Origen, id: string): Promise<void> {
    if (origen === 'LOTE' || origen === 'MOVIMIENTO')
      await manager.query(
        `SELECT 1 FROM inventario.bien WHERE id_bien = (SELECT id_bien FROM ${TABLA[origen]} = $1) FOR NO KEY UPDATE`,
        [id],
      );
    if (origen === 'CUOTA')
      await manager.query(
        `SELECT 1 FROM deuda.deuda WHERE id_deuda = (SELECT id_deuda FROM ${TABLA.CUOTA} = $1) FOR NO KEY UPDATE`,
        [id],
      );
    await manager.query(`SELECT 1 FROM ${TABLA[origen]} = $1 FOR NO KEY UPDATE`, [id]);
  }

  /** Sin decir otra fecha, va en la del registro. */
  private async fechaPropia({ manager }: Tarea, cuerpo: Cuerpo, registro: Fila): Promise<string> {
    const [{ cubierta }] = (await manager.query(
      'SELECT COALESCE($1::date <= max(fecha), false) AS cubierta FROM contabilidad.v_apertura_vigente',
      [registro.fecha],
    )) as Fila[];
    if (!cubierta) return String(registro.fecha);
    throw cuerpo.error(
      'fecha',
      'Este registro es anterior al balance de apertura. Si ya está incluido ahí, elige «Ya está en los libros»; si no, escribe la fecha del asiento.',
      'ANTES_DE_APERTURA',
      UNPROCESSABLE_ENTITY,
    );
  }

  private async exigirDeudaRevisada({ manager }: Tarea, elegido: Cuerpo, id: string): Promise<void> {
    const revisada = (await manager.query(
      `SELECT 1 FROM deuda.pago p JOIN deuda.deuda d USING (id_deuda) WHERE p.id_pago = $1 AND d.motivo IS NOT NULL`,
      [id],
    )) as unknown[];
    if (!revisada.length)
      throw elegido.error('id_origen', 'Revisa primero la deuda de esta cuota.', 'DEUDA_SIN_CLASIFICAR', CONFLICT);
  }

  private async cuentaElegida({ manager }: Tarea, cuerpo: Cuerpo): Promise<number> {
    const id = cuerpo.idObligatorio('id_cuenta', 'Elige contra qué cuenta se registra.');
    const [cuenta] = (await manager.query(
      `SELECT id_cuenta FROM contabilidad.cuenta WHERE id_cuenta = $1 AND lower(COALESCE(estado_registro, 'activo')) = 'activo'`,
      [id],
    )) as Fila[];
    if (cuenta) return Number(cuenta.id_cuenta);
    throw cuerpo.error('id_cuenta', 'Esa cuenta no está activa.', 'CUENTA_INACTIVA', UNPROCESSABLE_ENTITY);
  }
}
