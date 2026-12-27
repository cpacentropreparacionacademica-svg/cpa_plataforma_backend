import type { Response } from 'supertest';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { Cobros, crearCobros } from './cobros';

jest.setTimeout(900000);

/** Azar repetible: si falla, la semilla reproduce la misma secuencia. */
function azar(semilla: number) {
  let n = semilla;
  const siguiente = () => {
    n = (n * 1103515245 + 12345) % 2147483648;
    return n / 2147483648;
  };
  return {
    entero: (minimo: number, maximo: number) => minimo + Math.floor(siguiente() * (maximo - minimo + 1)),
    uno: <T>(lista: T[]): T => lista[Math.floor(siguiente() * lista.length)],
  };
}
const bs = (centavos: number) => (centavos / 100).toFixed(2);

describe('Operaciones al azar', () => {
  let s: Cobros;
  let referencia = 0;
  const total: Record<string, number> = {};
  let turno = 0;
  let fecha = '2027-03-01';
  beforeAll(async () => {
    s = await crearCobros('propiedades');
  });
  afterAll(() => s?.e.cerrar());

  it.each([11, 2027, 90210])('semilla %i: debe = haber y cada auxiliar = su cuenta', async (semilla) => {
    const { entero, uno } = azar(semilla);
    const conteo: Record<string, number> = {};

    const anotar = (nombre: string, { status, body }: Response) => {
      if (status >= 500) throw new Error(`${nombre} respondió ${status}: ${JSON.stringify(body)}`);
      const resultado = `${nombre} ${status < 300 ? 'ok' : body.error?.code}`;
      conteo[resultado] = (conteo[resultado] ?? 0) + 1;
      return body.data as Fila;
    };
    const alguna = async (consulta: string) => {
      const filas = await s.e.sql(consulta);
      // Sin este orden la semilla no repite la secuencia.
      filas.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return filas.length ? uno(filas) : null;
    };
    /** Reparte Bs 105,00 (90 minutos) al azar, a veces mal a propósito. */
    const reparto = (id: string): Fila => {
      if (entero(1, 10) === 1) return { id, falta: true, debe: '52.50' };
      const minutos = uno([0, 0, 30, 37, 60, 90]);
      // Lo acordado se envía siempre: al corregir reemplaza a lo anterior.
      const acordado = 10500 - uno([0, 0, entero(1, 2100), entero(2101, 10500)]);
      const falta = Math.max(acordado - Math.round((10500 * minutos) / 90), 0) + (entero(1, 25) === 1 ? 1 : 0);
      const efectivo = entero(0, falta);
      const qr = entero(0, falta - efectivo);
      if (efectivo && entero(1, 5) === 1) {
        // Paga de más y se confirma; a veces con otro importe, y se rechaza.
        const queda = entero(1, 3000);
        return {
          ...{ id, minutos_paquete: minutos, efectivo: bs(falta + queda) },
          ...{ queda_a_favor: bs(entero(1, 9) === 1 ? queda + 1 : queda) },
          ...{ total_acordado: bs(acordado), motivo_rebaja: uno(['PROMOCION', 'HERMANOS']) },
        };
      }
      return {
        ...{ id, minutos_paquete: minutos, efectivo: bs(efectivo), qr: bs(qr), debe: bs(falta - efectivo - qr) },
        ...{ total_acordado: bs(acordado), motivo_rebaja: uno(['PROMOCION', 'HERMANOS']) },
        // A veces es un pago mayor que se reparte: la siguiente clase puede usar lo que quede.
        ...(qr ? { referencia_qr: `REF-${entero(0, 3) ? (referencia += 1) : referencia}`, qr_total: '105.00' } : {}),
      };
    };
    const distintos = () => (entero(0, 2) ? [uno(s.alumnos)] : s.alumnos.slice(0, 2));

    const operaciones: Array<() => Promise<unknown>> = [
      async () => {
        const horas = ['08:00-09:30', '10:00-11:30', '12:00-13:30', '15:00-16:30', '17:00-18:30'];
        const [inicio, fin] = horas[turno % horas.length].split('-');
        if (turno && turno % horas.length === 0) {
          fecha = new Date(Date.parse(`${fecha}T00:00:00Z`) + 86_400_000 * entero(1, 3)).toISOString().slice(0, 10);
        }
        turno += 1;
        if (new Date(`${fecha}T00:00:00Z`).getUTCDay() === 0) return;
        const tutor = uno(['ana', 'beto'] as const);
        const pagos = distintos().map(reparto);
        await s.dictar(pagos, {
          ...{ fecha, inicio, fin, tutor, finReal: `${fin.slice(0, 2)}:${entero(0, 29) + 10}:${entero(10, 59)}` },
          soloCerrar: async (cerrar) => {
            const respuesta = await cerrar();
            anotar('cerrar', respuesta);
            if (respuesta.status === 200) return;
            // La clase no puede quedar abierta: se cierra como deuda.
            pagos.splice(0, pagos.length, ...pagos.map(({ id }) => ({ id, debe: '105.00' })));
            anotar('cerrar', await cerrar());
          },
        });
      },
      async () => {
        const [minutos, precio] = [entero(30, 700), entero(100, 90000)];
        const efectivo = entero(0, precio);
        const queda = entero(0, 3) ? 0 : entero(1, 5000);
        const pago = queda
          ? { efectivo: bs(precio + queda), queda_a_favor: bs(queda) }
          : { efectivo: bs(efectivo), debe: bs(precio - efectivo) };
        const datos = { minutos, precio: bs(precio), ...pago };
        const quien = uno([s.contador2, s.administracion]);
        anotar('vender', await s.conta('paquetes', { id_estudiante: uno(s.alumnos), ...datos }, quien));
      },
      ...[0, 1].map(() => async () => {
        const vendido = await alguna(
          `SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADO')`,
        );
        if (!vendido) return;
        const paquete = await s.leer(`paquetes/${vendido.id}`);
        const { version_fila, estado, precio, vendido: venta } = paquete;
        if (estado === 'POR_CONFIRMAR' && entero(0, 4) === 0) {
          const ruta = `paquetes/${vendido.id}/observar`;
          anotar('observar paquete', await s.conta(ruta, { version_fila, motivo: 'Al azar' }));
        } else if (estado === 'OBSERVADO' && entero(0, 1)) {
          const pago = { version_fila, efectivo: precio };
          anotar('corregir paquete', await s.conta(`paquetes/${vendido.id}/corregir`, pago, Number(venta.por)));
        } else anotar('confirmar paquete', await s.confirmarPaquete(paquete));
      }),
      async () => {
        // Paga todo lo que debe y algo más: lo que sobra queda a su favor.
        const id = uno(s.alumnos);
        const [{ debe }] = await s.e.sql(
          `SELECT COALESCE(SUM(saldo) * 100, 0)::int AS debe FROM contabilidad.partida_abierta WHERE id_estudiante = $1 AND saldo > 0`,
          [id],
        );
        const [{ hoy }] = await s.e.sql(`SELECT servicios_educativos.fn_agenda_ahora()::date::text AS hoy`);
        await s.darSaldo(id, (debe + entero(1, 20000)) / 100, hoy);
      },
      ...[0, 1].map(() => async () => {
        const viva = await alguna(
          `SELECT d.id_declaracion AS id, a.id_estudiante FROM contabilidad.declaracion_cobro d
             JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
            WHERE d.estado IN ('POR_CONFIRMAR', 'OBSERVADA') AND a.debe > 0
              AND contabilidad.fn_saldo_a_favor(a.id_estudiante, d.fecha, d.id_cita) > 0`,
        );
        if (!viva) return;
        const { version_fila, alumnos } = await s.leer(`declaraciones/${viva.id}`);
        const alumno = alumnos.find(({ id }: Fila) => id === String(viva.id_estudiante));
        const hasta = Math.min(
          Number(alumno.saldo_a_favor_disponible),
          Number(alumno.debe) + Number(alumno.saldo_a_favor),
        );
        const cuerpo = { version_fila, id_estudiante: alumno.id, importe: bs(entero(0, Math.round(hasta * 100))) };
        anotar('usar saldo', await s.conta(`declaraciones/${viva.id}/saldo-a-favor`, cuerpo));
      }),
      ...[0, 1, 2].map(() => async () => {
        const viva = await alguna(
          `SELECT id_declaracion AS id FROM contabilidad.declaracion_cobro WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADA')`,
        );
        if (!viva) return;
        const declaracion = await s.leer(`declaraciones/${viva.id}`);
        const pendiente = declaracion.alumnos.find((a: Fila) => Number(a.por_autorizar) > 0);
        if (pendiente) {
          anotar('confirmar', await s.confirmar(declaracion));
          const [{ version }] = await s.e.sql(
            `SELECT version_registro AS version FROM servicios_educativos.cita WHERE id_cita = $1`,
            [declaracion.id_cita],
          );
          const aprobar = uno([true, false]);
          const decision = { version, id_estudiante: pendiente.id, aprobar, motivo: 'Al azar' };
          const sesion = { usuario: s.administracion, clave: clave() };
          const ruta = `agenda/citas/${declaracion.id_cita}/rebajas/resolver`;
          anotar(aprobar ? 'aprobar rebaja' : 'rechazar rebaja', await s.e.llamar('post', ruta, decision, sesion));
          return;
        }
        const esperan = new Set<string>(
          declaracion.alumnos.flatMap((a: Fila) => a.paquetes_sin_confirmar.map(({ id }: Fila) => id)),
        );
        for (const id of esperan) anotar('confirmar paquete', await s.confirmarPaquete(await s.leer(`paquetes/${id}`)));
        const efectivo = declaracion.alumnos.reduce(
          (t: number, a: Fila) => t + Math.round(Number(a.efectivo) * 100),
          0,
        );
        const recibido = {
          efectivo_recibido: bs(Math.max(efectivo + uno([0, 0, 0, -entero(0, 500), entero(0, 300)]), 0)),
        };
        const [{ hoy }] = await s.e.sql(`SELECT servicios_educativos.fn_agenda_ahora()::date::text AS hoy`);
        if (hoy > declaracion.fecha && entero(0, 3) === 0) Object.assign(recibido, { fecha_contable: hoy });
        const personas = [s.contador, s.contador2];
        const respuestas = await Promise.all(personas.map((quien) => s.confirmar(declaracion, recibido, quien)));
        respuestas.forEach((respuesta) => anotar('confirmar', respuesta));
        const codigos = respuestas.map(({ status, body }) => (status === 200 ? 'ok' : body.error.code));
        // El saldo a favor pudo anularse, o el paquete asentarse otro día: ninguno de los dos la confirma.
        const impide = ['SALDO_A_FAVOR_INSUFICIENTE', 'FECHA_INVALIDA'].find((codigo) => codigos.includes(codigo));
        if (impide) expect(codigos).toEqual([impide, impide]);
        else expect(codigos.sort()).toEqual(['VERSION_DESACTUALIZADA', 'ok']);
      }),
      async () => {
        const viva = await alguna(
          `SELECT d.id_declaracion AS id, d.id_cita, d.version_registro AS version_fila, t.id_persona AS tutor
             FROM contabilidad.declaracion_cobro d JOIN persona.persona_tutor t USING (id_tutor) WHERE d.estado = 'POR_CONFIRMAR'`,
        );
        if (!viva) return;
        const { version_fila } = viva;
        anotar('observar', await s.conta(`declaraciones/${viva.id}/observar`, { version_fila, motivo: 'Revisar' }));
        const sesion = { usuario: Number(viva.tutor), clave: clave() };
        const cita = await s.e.ok('get', `tutor/citas/${viva.id_cita}`, undefined, sesion);
        const alumnos = cita.alumnos.map(({ id }: Fila) =>
          cita.numero_clase && cita.hora_fin_real
            ? { falta: false, ...reparto(id) }
            : { id, falta: true, debe: '52.50' },
        );
        anotar(
          'corregir',
          await s.e.llamar('post', `tutor/citas/${viva.id_cita}/corregir`, { version: cita.version, alumnos }, sesion),
        );
      },
      async () => {
        const hecha = await alguna(
          `SELECT id_declaracion AS id FROM contabilidad.declaracion_cobro WHERE estado = 'CONFIRMADA'`,
        );
        if (hecha) anotar('devolver', await s.conta(`declaraciones/${hecha.id}/devolver`, { motivo: 'Al azar' }));
      },
      async () => {
        const paquete = await alguna(
          `SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno WHERE estado = 'VIGENTE'`,
        );
        if (paquete)
          anotar('anular paquete', await s.contaConCaja(`paquetes/${paquete.id}/anular`, { motivo: 'Al azar' }));
      },
      ...[0, 1].map(() => async () => {
        const deuda = await alguna(
          `SELECT id_estudiante, id_tutor, (SUM(saldo) * 100)::int AS saldo FROM contabilidad.partida_abierta
            WHERE entidad_tipo IN ('ESTUDIANTE_CXC', 'TUTOR_CXC') GROUP BY 1, 2 HAVING SUM(saldo) > 0`,
        );
        if (!deuda) return;
        const ruta = deuda.id_tutor ? `rendicion/${deuda.id_tutor}` : `deudas/${deuda.id_estudiante}`;
        const [{ favor }] = await s.e.sql(
          `SELECT (contabilidad.fn_saldo_a_favor($1, servicios_educativos.fn_agenda_ahora()::date) * 100)::int AS favor`,
          [deuda.id_estudiante],
        );
        const usa = deuda.id_tutor || !favor ? 0 : entero(0, Math.min(favor, deuda.saldo));
        if (!deuda.id_tutor && !usa && entero(0, 1)) {
          const queda = entero(1, 4000);
          const deMas = { efectivo: bs(deuda.saldo + queda), queda_a_favor: bs(queda) };
          anotar('cobrar de más', await s.conta(`${ruta}/cobros`, deMas));
          return;
        }
        const pago = { efectivo: bs(entero(usa ? 0 : 1, deuda.saldo - usa)), saldo_a_favor: bs(usa) };
        anotar(usa ? 'cobrar con saldo' : 'cobrar', await s.conta(`${ruta}/cobros`, pago));
      }),
      async () => {
        const conSaldo = await alguna(
          `SELECT id_estudiante, (contabilidad.fn_saldo_a_favor(id_estudiante, servicios_educativos.fn_agenda_ahora()::date) * 100)::int AS favor
             FROM contabilidad.partida_abierta WHERE id_estudiante IS NOT NULL GROUP BY 1
           HAVING contabilidad.fn_saldo_a_favor(id_estudiante, servicios_educativos.fn_agenda_ahora()::date) > 0`,
        );
        if (!conSaldo) return;
        const cuerpo = { importe: bs(entero(1, conSaldo.favor)), motivo: 'Al azar' };
        const hecha = anotar(
          'devolver saldo',
          await s.contaConCaja(`deudas/${conSaldo.id_estudiante}/devoluciones`, cuerpo),
        );
        if (hecha && entero(0, 2) === 0) {
          anotar('anular devolución', await s.conta(`devoluciones/${hecha.id}/anular`, { motivo: 'Al azar' }));
        }
      },
      async () => {
        const recibo = await alguna(`SELECT id_recibo AS id FROM contabilidad.recibo_cobro`);
        if (recibo) anotar('anular recibo', await s.conta(`recibos/${recibo.id}/anular`, { motivo: 'Al azar' }));
      },
      async () => {
        const id_tutor = uno([s.tutorAna, s.tutorBeto]);
        const [{ hoy }] = await s.e.sql(`SELECT servicios_educativos.fn_agenda_ahora()::date::text AS hoy`);
        const desde = `${hoy.slice(0, 8)}01`;
        const lista = anotar('preparar', await s.conta('liquidaciones', { id_tutor, desde, hasta: hoy }));
        if (!lista || entero(0, 3) === 0) return;
        const { version_fila } = lista;
        const aprobada = anotar('aprobar', await s.conta(`liquidaciones/${lista.id}/aprobar`, { version_fila }));
        if (entero(0, 2) === 0) return;
        const tope = Math.min(Number(aprobada.faltantes_pendientes), Number(aprobada.total)) * 100;
        const cuerpo = {
          version_fila: aprobada.version_fila,
          medio: 'EFECTIVO',
          descuento_faltantes: bs(entero(0, Math.round(tope))),
        };
        anotar('pagar', await s.conta(`liquidaciones/${lista.id}/pagar`, cuerpo));
      },
      async () => {
        const liquidacion = await alguna(
          `SELECT id_pago_tutor AS id FROM contabilidad.pago_tutor WHERE estado_pago <> 'ANULADO'`,
        );
        if (liquidacion)
          anotar('anular liquidación', await s.conta(`liquidaciones/${liquidacion.id}/anular`, { motivo: 'Al azar' }));
      },
      async () => {
        const asiento = await alguna(
          `SELECT id_transaccion AS id FROM contabilidad.transaccion WHERE fecha_transaccion >= '2027-01-01' AND id_transaccion_revertida IS NULL`,
        );
        if (asiento)
          anotar('revertir', await s.contaConCaja(`transaccion/${asiento.id}/revert`, { motivo: 'Al azar' }));
      },
    ];

    /** La rebaja de la cita y la declarada son la misma, también por autorizar. */
    const rebajasDistintas = () =>
      s.e.sql(
        `SELECT d.numero FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
           JOIN servicios_educativos.cita_estudiante e ON e.id_cita = d.id_cita AND e.id_estudiante = a.id_estudiante
          WHERE d.estado <> 'RETIRADA' AND NOT a.falta
            AND (a.descuento + a.por_autorizar, a.por_autorizar) <> (COALESCE(e.descuento_monto, 0), e.descuento_por_autorizar)`,
      );

    await operaciones[0]();
    for (let i = 1; i <= 300; i += 1) {
      await (i % 3 === 0 ? operaciones[0] : uno(operaciones))();
      if (i % 30 === 0) await s.cuadra();
      if (i % 30 === 0) expect(await rebajasDistintas()).toEqual([]);
    }
    await s.cuadra();
    expect(await s.leer('cuadre')).toMatchObject({
      cuadra: true,
      incidencias: [],
      // Venía con los datos iniciales: una cuenta por cobrar que no es de ningún alumno.
      diferencias: [{ auxiliar_de: 'SIN_TITULAR', diferencia: '500.60' }],
    });
    for (const [paso, veces] of Object.entries(conteo)) total[paso] = (total[paso] ?? 0) + veces;
    console.info(JSON.stringify(conteo, null, 1));
  });

  it('entre todas pasaron por todo lo que mueve saldos', () => {
    for (const paso of [
      'cerrar',
      'vender',
      'confirmar paquete',
      'observar paquete',
      'corregir paquete',
      'usar saldo',
      'cobrar con saldo',
      'cobrar de más',
      'devolver saldo',
      'anular devolución',
      'confirmar',
      'corregir',
      'devolver',
      'cobrar',
      'anular recibo',
      'pagar',
      'revertir',
      'aprobar rebaja',
      'rechazar rebaja',
    ]) {
      expect(total[`${paso} ok`] ?? 0).toBeGreaterThan(0);
    }
  });
});
