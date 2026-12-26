import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { DineroService } from './dinero.service';
import { Cuerpo } from './dominio/cuerpo';
import { aTexto, bs, centavos, importeObligatorio, repartirEntre } from './dominio/importe';
import { activo, comparable, Fila, RegistroService, Tarea } from './registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

/** A quién le compra el centro, cuánto se le debe y lo que se le va pagando. */
@Injectable()
export class ProveedoresService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registro: RegistroService,
    private readonly dinero: DineroService,
  ) {}

  async registrarProveedor(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('proveedor', datos, solicitud, (tarea, cuerpo) =>
      this.nuevoProveedor(tarea, cuerpo),
    );
    return { success: true, message: `${data.nombre} quedó registrado.`, data };
  }

  /** Lo que se debe a cada proveedor, y si suma lo mismo que su cuenta en contabilidad. */
  async porPagar() {
    // Si el contador cambió la cuenta, lo anterior sigue debiéndose en la suya: cuentan todas.
    const cuentas = `(SELECT ${await this.dinero.cuenta(this.dataSource.manager, 'PASIVO_PROVEEDORES')}
      UNION SELECT id_cuenta_por_pagar FROM contabilidad.compra WHERE id_cuenta_por_pagar IS NOT NULL
      UNION SELECT id_cuenta_pasivo FROM deuda.deuda WHERE motivo = 'COMPRA_CREDITO')`;
    const [compras, deudas, [{ mayor }]] = (await Promise.all([
      this.dataSource.query(
        `SELECT p.id_proveedor::text AS id_proveedor, p.nombre_proveedor AS nombre, c.id_compra::text AS id_compra, c.numero, c.fecha,
                c.detalle, c.total, s.pagado, s.saldo, c.fecha_limite
           FROM contabilidad.v_compra_saldo s JOIN contabilidad.compra c USING (id_compra)
           JOIN persona.proveedor p ON p.id_proveedor = s.id_proveedor
          WHERE s.saldo > 0 ORDER BY c.fecha, c.id_compra`,
      ),
      this.dataSource.query(
        `SELECT p.id_proveedor::text AS id_proveedor, p.nombre_proveedor AS nombre, sum(s.saldo) AS saldo
           FROM deuda.v_deuda_saldo s JOIN deuda.deuda d USING (id_deuda) JOIN persona.proveedor p ON p.id_proveedor = s.id_proveedor
          WHERE s.saldo > 0 AND d.id_cuenta_pasivo IN ${cuentas} GROUP BY 1, 2`,
      ),
      this.dataSource.query(
        `SELECT COALESCE(sum(haber - debe), 0) AS mayor FROM contabilidad.v_movimiento_contable WHERE id_cuenta IN ${cuentas}`,
      ),
    ])) as [Fila[], Fila[], Fila[]];
    const lista = new Map<string, { nombre: string; compras: Fila[]; por_compras: number; por_deudas: number }>();
    const de = ({ id_proveedor, nombre }: Fila) => {
      const fila = lista.get(String(id_proveedor)) ?? {
        nombre: String(nombre),
        compras: [],
        por_compras: 0,
        por_deudas: 0,
      };
      lista.set(String(id_proveedor), fila);
      return fila;
    };
    for (const { id_proveedor, nombre, ...compra } of compras) {
      const fila = de({ id_proveedor, nombre });
      fila.compras.push({
        ...compra,
        total: Number(compra.total),
        pagado: Number(compra.pagado),
        saldo: Number(compra.saldo),
      });
      fila.por_compras += centavos(compra.saldo);
    }
    for (const deuda of deudas) de(deuda).por_deudas += centavos(deuda.saldo);
    const proveedores = [...lista].map(([id_proveedor, fila]) => ({
      id_proveedor,
      nombre: fila.nombre,
      por_compras: fila.por_compras / 100,
      por_deudas: fila.por_deudas / 100,
      total: (fila.por_compras + fila.por_deudas) / 100,
      compras: fila.compras,
    }));
    proveedores.sort((a, b) => b.total - a.total || a.nombre.localeCompare(b.nombre, 'es'));
    const total = proveedores.reduce((suma, fila) => suma + Math.round(fila.total * 100), 0);
    return {
      success: true,
      message: 'Lo que se debe a proveedores.',
      data: {
        proveedores,
        total: total / 100,
        en_contabilidad: Number(mayor),
        // Por ejemplo, lo que quedó en la apertura sin decir a quién.
        sin_detalle: (centavos(mayor) - total) / 100,
      },
    };
  }

  /** Cubre primero la compra elegida o, sin elegir, las más antiguas. */
  async pagar(idProveedor: string, datos: unknown, solicitud: SolicitudIdempotente) {
    const contenido = { ...(datos as Fila), id_proveedor: idProveedor };
    const data = await this.registro.ejecutar('pago-proveedor', contenido, solicitud, async (tarea, cuerpo) => {
      const { manager, actor } = tarea;
      const id = cuerpo.idObligatorio('id_proveedor', 'Elige a quién se le paga.');
      const pagado = importeObligatorio(cuerpo, 'importe', 'Escribe cuánto se pagó.');
      const fecha = await this.dinero.fecha(tarea, cuerpo, 'fecha_pago');
      const compra = cuerpo.id('id_compra');
      const [proveedor] = (await manager.query(
        `SELECT nombre_proveedor AS nombre FROM persona.proveedor WHERE id_proveedor = $1 FOR NO KEY UPDATE`,
        [id],
      )) as Fila[];
      if (!proveedor)
        throw cuerpo.error('id_proveedor', 'Ese proveedor no existe.', 'NO_ENCONTRADO', HttpStatus.NOT_FOUND);
      // Con el proveedor ya bloqueado: otro pago simultáneo espera y encuentra este saldo.
      const pendientes = (await manager.query(
        `SELECT c.id_compra::text AS id, c.numero, c.fecha, s.saldo, c.id_cuenta_por_pagar AS cuenta
           FROM contabilidad.v_compra_saldo s JOIN contabilidad.compra c USING (id_compra)
          WHERE s.id_proveedor = $1 AND s.saldo > 0 AND ($2::bigint IS NULL OR s.id_compra = $2) ORDER BY c.fecha, c.id_compra`,
        [id, compra],
      )) as Array<{ id: string; numero: string; fecha: string; saldo: string; cuenta: string }>;
      const debido = pendientes.reduce((suma, { saldo }) => suma + centavos(saldo), 0);
      if (pagado > debido)
        throw cuerpo.error(
          'importe',
          debido ? `Solo se le deben ${bs(debido)}.` : `A ${String(proveedor.nombre)} no se le debe ninguna compra.`,
          'MAYOR_AL_SALDO',
          CONFLICT,
        );
      const partes = repartirEntre(
        pendientes.map((fila) => ({ id: fila.id, saldo: centavos(fila.saldo) })),
        pagado,
      );
      const cubiertas = pendientes.slice(0, partes.length);
      const posterior = cubiertas.find((fila) => fila.fecha > fecha);
      if (posterior)
        throw cuerpo.error(
          'fecha_pago',
          `La compra ${posterior.numero} es posterior a ese día. Revisa la fecha.`,
          'FECHA_INVALIDA',
          UNPROCESSABLE_ENTITY,
        );

      const { medio, salida } = await this.dinero.medio(tarea, cuerpo, pagado, fecha);
      const numero = await this.dinero.numero(manager, 'PP', fecha);
      const asiento = await this.dinero.contabilizar(tarea, {
        tipo: 'GENERAL',
        subTipo: 'PAGO_PROVEEDOR',
        fecha,
        glosa: `Pago ${numero} a ${String(proveedor.nombre)}: ${cubiertas.map((fila) => fila.numero).join(', ')}`,
        lineas: [
          ...cubiertas.map((fila, i) => ({ cuenta: Number(fila.cuenta), debe: partes[i].importe })),
          ...(await this.dinero.lineasDeSalida(manager, salida)),
        ],
        referencias: { id_proveedor: id },
        salida,
      });
      const [{ id_pago_proveedor }] = (await manager.query(
        `INSERT INTO contabilidad.pago_proveedor (numero, fecha, id_proveedor, importe, medio, detalle, id_transaccion, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id_pago_proveedor`,
        [numero, fecha, id, aTexto(pagado), medio, cuerpo.texto('detalle', 200), asiento, actor ?? null],
      )) as Fila[];
      for (const parte of partes) {
        await manager.query(
          `INSERT INTO contabilidad.pago_proveedor_compra (id_pago_proveedor, id_compra, importe) VALUES ($1, $2, $3)`,
          [id_pago_proveedor, parte.id, aTexto(parte.importe)],
        );
      }
      return {
        id_pago_proveedor: String(id_pago_proveedor),
        numero,
        id_transaccion: asiento,
        proveedor: proveedor.nombre,
        importe: pagado / 100,
        saldo: (await this.debido(tarea, id)) / 100,
        caja_cerrada: await this.dinero.cajaCerrada(manager, asiento),
      };
    });
    return { success: true, message: `Pago ${data.numero} registrado.`, data };
  }

  /** Lo que se le debe por compras, en centavos. */
  async debido({ manager }: Tarea, idProveedor: string): Promise<number> {
    const [{ saldo }] = (await manager.query(
      'SELECT COALESCE(sum(saldo), 0) AS saldo FROM contabilidad.v_compra_saldo WHERE id_proveedor = $1',
      [idProveedor],
    )) as Fila[];
    return centavos(saldo);
  }

  /** El proveedor elegido, uno nuevo, o ninguno si no se dijo. */
  async elegir(tarea: Tarea, cuerpo: Cuerpo): Promise<string | null> {
    const nuevo = cuerpo.parte('proveedor');
    if (nuevo) return (await this.nuevoProveedor(tarea, nuevo)).id_proveedor;
    const id = cuerpo.id('id_proveedor');
    if (id) await this.exigirProveedor(tarea, cuerpo, id);
    return id;
  }

  private async nuevoProveedor(tarea: Tarea, cuerpo: Cuerpo) {
    const nombre = cuerpo.textoObligatorio('nombre', 180, 'Escribe el nombre.');
    const [telefono, categoria] = [cuerpo.texto('telefono', 100), cuerpo.texto('categoria', 100)];
    await this.registro.exigir(tarea, 'PERSONAS.PROVEEDOR.CREATE', 'registrar proveedores');
    await this.registro.deAUno(tarea, `proveedor ${nombre}`);
    const [igual] = (await tarea.manager.query(
      `SELECT nombre_proveedor FROM persona.proveedor p WHERE ${comparable('p.nombre_proveedor')} = ${comparable('$1::text')} AND ${activo('p')} LIMIT 1`,
      [nombre],
    )) as Fila[];
    if (igual) throw cuerpo.error('nombre', `Ya está registrado: ${igual.nombre_proveedor}.`, 'YA_EXISTE', CONFLICT);
    const [fila] = (await tarea.manager.query(
      `INSERT INTO persona.proveedor (nombre_proveedor, telefono, categoria, id_usuario_creador) VALUES ($1, $2, $3, $4) RETURNING id_proveedor`,
      [nombre, telefono, categoria, tarea.actor ?? null],
    )) as Fila[];
    return { id_proveedor: String(fila.id_proveedor), nombre };
  }

  private async exigirProveedor({ manager }: Tarea, cuerpo: Cuerpo, id: string): Promise<void> {
    const filas = (await manager.query(`SELECT 1 FROM persona.proveedor p WHERE id_proveedor = $1 AND ${activo('p')}`, [
      id,
    ])) as unknown[];
    if (!filas.length)
      throw cuerpo.error(
        'id_proveedor',
        'El proveedor elegido ya no está disponible.',
        'REFERENCIA_INEXISTENTE',
        UNPROCESSABLE_ENTITY,
      );
  }
}
