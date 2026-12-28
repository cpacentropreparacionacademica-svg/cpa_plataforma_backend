import type { Response } from 'supertest';
import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';
import { REGLAS } from './reglas';

jest.setTimeout(900000);

const bs = (centavos: number) => (centavos / 100).toFixed(2);
const cts = (importe: string) => Math.round(Number(importe) * 100);
const ABIERTO = `estado IN ('POR_REVISAR', 'OBSERVADO')`;
const COBRO = `SELECT id_cobro::text AS id, id_estudiante::text AS alumno, id_usuario_creador::int AS quien, version_registro AS version_fila FROM contabilidad.cobro_caja`;
const DIA = 86_400_000;
const masDias = (dia: string, n: number) =>
  new Date(Date.parse(`${dia}T00:00:00Z`) + DIA * n).toISOString().slice(0, 10);
const esDomingo = (dia: string) => new Date(`${dia}T00:00:00Z`).getUTCDay() === 0;

/** Repite las elecciones, no el orden en que terminan los envíos: eso lo decide la base. */
function azar(semilla: number) {
  let n = semilla;
  const siguiente = () => (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648;
  return {
    entero: (minimo: number, maximo: number) => minimo + Math.floor(siguiente() * (maximo - minimo + 1)),
    uno: <T>(lista: T[]): T => lista[Math.floor(siguiente() * lista.length)],
  };
}

describe('Cajeros, contadores y dirección a la vez', () => {
  let s: Ventanilla;
  afterEach(() => s?.e.cerrar());
  const total: Record<string, number> = {};

  const revisarTodo = async (cuando: string) => {
    const mal: Record<string, unknown> = await descuadres(s.e);
    for (const [regla, consulta] of Object.entries(REGLAS)) {
      const filas = await s.e.sql(consulta);
      if (filas.length) mal[regla] = filas.slice(0, 3);
    }
    const { libros, totales } = await s.leer('deudas');
    if (!libros.cuadra || libros.por_cobrar !== totales.debe) mal['quién debe y el mayor'] = { libros, totales };
    expect([cuando, mal]).toEqual([cuando, {}]);
  };

  it.each([5, 77, 2028])(
    'semilla %i: nada se cobra dos veces y deshacer todo deja como al empezar',
    async (semilla) => {
      s = await abrirVentanilla('cobro_simultaneas');
      const { entero, uno } = azar(semilla);
      const anotar = (que: string, { status, body }: Response): Fila | null => {
        if (status >= 500) throw new Error(`${que} respondió ${status}: ${JSON.stringify(body)}`);
        const resultado = `${que} ${status < 300 ? 'ok' : body.error?.code}`;
        total[resultado] = (total[resultado] ?? 0) + 1;
        return status < 300 ? body.data : null;
      };
      const cajeros = [s.cajero, s.cajero2, s.contador2];
      const contadores = [s.contador, s.contador2];
      const alumnos = s.alumnos.slice(0, 3);
      const paquete = await s.paquete(3, 100.01);
      const bienes = [
        await s.producto(60),
        await s.producto(60, { metodo_valuacion: 'PEPS', precio_referencia: 7.35 }),
      ];
      const motivo = 'A la vez';
      const alguno = async (consulta: string): Promise<Fila | null> => {
        const lista = await s.e.sql(`SELECT * FROM (${consulta}) x ORDER BY id::bigint`);
        return lista.length ? uno(lista) : null;
      };
      const dosVeces = (trabajo: (vez: number) => Promise<unknown>) => Promise.all([trabajo(0), trabajo(1)]);

      const renglonesDe = (vista: Fila, quien: number): Fila[] => {
        const renglones: Fila[] = [];
        for (const { id_partida, saldo, rebaja_maxima } of vista.pendientes) {
          const libre = cts(saldo);
          if (!libre || !entero(0, 2)) continue;
          const importe = entero(1, libre);
          const rebaja = entero(0, 2) ? 0 : entero(1, cts(rebaja_maxima) + 300);
          renglones.push({
            ...{ tipo: 'DEUDA', id_partida, importe: bs(importe) },
            ...(rebaja && importe + rebaja <= libre ? { rebaja: { importe: bs(rebaja), motivo } } : {}),
          });
        }
        for (const { id_cita, precio, pagado } of vista.clases) {
          const falta = cts(precio) - cts(pagado);
          if (falta > 0 && entero(0, 1)) renglones.push({ tipo: 'CLASE', id_cita, importe: bs(entero(1, falta)) });
        }
        for (const { id, saldo } of vista.castigadas) {
          if (entero(0, 1)) renglones.push({ tipo: 'CASTIGADA', id_castigo: id, importe: bs(entero(1, cts(saldo))) });
        }
        // Un cargo lo crea quien puede: el cajero no.
        if (quien === s.contador2 && entero(0, 1)) {
          const clase = uno(['OTRO', 'ANTERIOR']);
          renglones.push({ tipo: 'CARGO', clase, concepto: 'Un cargo', importe: bs(entero(1, 9000)) });
        }
        if (!entero(0, 3)) renglones.push({ tipo: 'PAQUETE', id_paquete: paquete });
        if (!entero(0, 2)) renglones.push({ tipo: 'PRODUCTO', id_bien: uno(bienes), cantidad: String(entero(1, 6)) });
        if (!renglones.length || !entero(0, 4)) renglones.push({ tipo: 'ANTICIPO', importe: bs(entero(100, 9000)) });
        return renglones;
      };
      /** Paga con lo que haya: saldo, QR repartido, efectivo con vuelto o algo de más. */
      const cobroPara = async (alumno: string, quien: number): Promise<Fila | null> => {
        const vista = await s.verCaja(`cobrar/alumnos/${alumno}`, quien);
        const cuerpo: Fila = { id_estudiante: alumno, renglones: renglonesDe(vista, quien) };
        const { body, status } = await s.previa(cuerpo, quien);
        if (status !== 200) return null;
        const suma = cts(body.data.total);
        const anticipos = cuerpo.renglones
          .filter(({ tipo }: Fila) => tipo === 'ANTICIPO')
          .reduce((t: number, { importe }: Fila) => t + cts(importe), 0);
        const saldo = Math.min(cts(vista.saldo_a_favor.disponible), suma - anticipos);
        const aFavor = saldo > 0 && entero(0, 1) ? entero(1, saldo) : 0;
        const qr = entero(0, 1) ? entero(0, Math.min(suma - aFavor, 15000)) : 0;
        const fiable = body.data.renglones
          .filter(({ tipo }: Fila) => ['PAQUETE', 'PRODUCTO', 'CARGO'].includes(tipo))
          .reduce((t: number, { importe }: Fila) => t + cts(importe), 0);
        const puede = Math.min(fiable, suma - aFavor - qr);
        const debe = puede > 0 && entero(0, 1) ? (entero(0, 1) ? puede : entero(1, puede)) : 0;
        if (debe) total['queda debiendo'] = (total['queda debiendo'] ?? 0) + 1;
        const queda = !aFavor && !debe && !entero(0, 4) ? entero(1, 2000) : 0;
        const efectivo = suma - aFavor - qr - debe + queda;
        return {
          ...{ ...cuerpo, saldo_a_favor: bs(aFavor), queda_a_favor: bs(queda), qr: bs(qr), debe: bs(debe) },
          efectivo: bs(efectivo && efectivo + (!debe && entero(0, 1) ? entero(0, 5000) : 0)),
          ...(qr ? { referencia_qr: `QR-${entero(1, 15)}`, qr_total: '150.00' } : {}),
        };
      };

      const cobrar = async () => {
        const [quien, alumno] = [uno(cajeros), uno(alumnos)];
        const cuerpo = await cobroPara(alumno, quien);
        if (!cuerpo) return;
        // Dos cobran lo mismo que vieron; a veces es el mismo envío, repetido.
        const llave = clave();
        const repetido = !entero(0, 2);
        await dosVeces(async (vez) =>
          anotar(
            repetido ? 'reenviar' : 'cobrar',
            await s.cobrar({ ...cuerpo, es_otra: true }, quien, repetido || !vez ? llave : clave()),
          ),
        );
      };
      const revisar = async () => {
        const cobro = await alguno(`${COBRO} WHERE estado = 'POR_REVISAR'`);
        if (cobro) await dosVeces(async () => anotar('revisar', await s.revisar(cobro.id, {}, uno(contadores))));
      };
      const resolverRebaja = async () => {
        const rebaja = await alguno(
          `SELECT id_rebaja::text AS id, estado, version_registro AS version_fila FROM contabilidad.rebaja_deuda WHERE estado IN ('POR_AUTORIZAR', 'POR_REVISAR')`,
        );
        if (!rebaja) return;
        const { id, estado, version_fila } = rebaja;
        const quien = estado === 'POR_AUTORIZAR' ? s.direccion : s.contador;
        const paso = !entero(0, 3) ? 'rechazar' : estado === 'POR_AUTORIZAR' ? 'aprobar' : 'revisar';
        const cuerpo = paso === 'rechazar' ? { motivo } : { version_fila };
        await dosVeces(async () => anotar(`${paso} rebaja`, await s.conta(`rebajas/${id}/${paso}`, cuerpo, quien)));
      };
      const operaciones: Array<() => Promise<unknown>> = [
        ...[cobrar, cobrar, cobrar, revisar, revisar, revisar, resolverRebaja, resolverRebaja],
        async () => {
          const cobro = await alguno(`${COBRO} WHERE estado = 'POR_REVISAR'`);
          if (!cobro) return;
          await dosVeces(async () => anotar('observar', await s.conta(`cobros/${cobro.id}/observar`, { motivo })));
        },
        async () => {
          const cobro = await alguno(`${COBRO} WHERE ${ABIERTO} AND id_estudiante IS NOT NULL`);
          const cuerpo = cobro && (await cobroPara(cobro.alumno, cobro.quien));
          if (!cuerpo) return;
          const { id, quien, version_fila } = cobro;
          await dosVeces(async () =>
            anotar('corregir', await s.caja(`cobros/${id}/corregir`, { ...cuerpo, version_fila }, quien)),
          );
        },
        async () => {
          const cobro = await alguno(`${COBRO} WHERE ${ABIERTO}`);
          if (!cobro) return;
          const { id, quien, version_fila } = cobro;
          await dosVeces(async () =>
            anotar('anular propio', await s.caja(`cobros/${id}/anular`, { motivo, version_fila }, quien)),
          );
        },
        async () => {
          const cobro = await alguno(`${COBRO} WHERE estado = 'REVISADO'`);
          if (cobro)
            await dosVeces(async () => anotar('anular', await s.contaConCaja(`cobros/${cobro.id}/anular`, { motivo })));
        },
        async () => {
          const deuda = await alguno(
            `SELECT id_partida::text AS id, (saldo * 100)::int AS saldo FROM contabilidad.partida_abierta WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND saldo > 0`,
          );
          if (!deuda) return;
          const cuerpo = { id_partida: deuda.id, importe: bs(entero(1, deuda.saldo)), motivo, es_otra: true };
          await dosVeces(async () => anotar('rebajar', await s.caja('rebajas', cuerpo)));
        },
        async () => {
          const deuda = await alguno(
            `SELECT id_partida::text AS id, id_estudiante::text AS alumno, ((saldo - contabilidad.fn_apartado_partida(id_partida)) * 100)::int AS libre
             FROM contabilidad.partida_abierta WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND saldo > contabilidad.fn_apartado_partida(id_partida)`,
          );
          if (!deuda) return;
          const partidas = [{ id_partida: deuda.id, importe: bs(entero(1, deuda.libre)) }];
          const cuerpo = { id_estudiante: deuda.alumno, partidas, motivo };
          const propuesto = anotar('proponer', await s.conta('castigos', cuerpo));
          if (!propuesto || !entero(0, 3)) return;
          await dosVeces(async () =>
            anotar('castigar', await s.conta(`castigos/${propuesto.id}/aprobar`, {}, s.direccion)),
          );
        },
        // Los caminos de antes, sobre las mismas deudas y el mismo saldo.
        async () => {
          const alumno = uno(alumnos);
          const { saldo_a_favor, pendientes } = await s.leer(`deudas/${alumno}`);
          const debe = pendientes.reduce((t: number, { saldo }: Fila) => t + cts(saldo), 0);
          if (debe <= 0) return;
          const usa = Math.min(cts(saldo_a_favor.disponible), debe);
          const cuerpo = { efectivo: bs(debe - usa), saldo_a_favor: bs(usa), es_otra: true };
          await dosVeces(async () => anotar('cobrar antes', await s.conta(`deudas/${alumno}/cobros`, cuerpo)));
        },
        async () => {
          const alumno = uno(alumnos);
          const { disponible } = (await s.leer(`deudas/${alumno}`)).saldo_a_favor;
          if (cts(disponible) <= 0) return;
          const cuerpo = { importe: disponible, motivo, es_otra: true };
          await dosVeces(async () =>
            anotar('devolver saldo', await s.contaConCaja(`deudas/${alumno}/devoluciones`, cuerpo)),
          );
        },
        async () => {
          const asiento = await alguno(
            `SELECT id_transaccion::text AS id FROM contabilidad.transaccion WHERE id_transaccion_revertida IS NULL AND id_usuario_creador IN (${contadores.join()}, ${s.direccion})`,
          );
          if (!asiento) return;
          await dosVeces(async () =>
            anotar('revertir', await s.contaConCaja(`transaccion/${asiento.id}/revert`, { motivo })),
          );
        },
        async () => {
          const vistos = (await s.leer('por-revisar?limite=6')).documentos;
          if (!vistos.length) return;
          const documentos = vistos.map(({ tipo, id, version_fila }: Fila) => ({ tipo, id, version_fila }));
          await dosVeces(async () => {
            const hecho = anotar('check', await s.conta('por-revisar/check', { documentos }));
            const interno = hecho?.fallidos.find(({ code }: Fila) => code === 'ERROR_INTERNO');
            if (interno) throw new Error(JSON.stringify(interno));
          });
        },
      ];

      let dia = '2027-03-01';
      for (let ronda = 0; ronda < 30; ronda += 1) {
        const hora = HORAS[ronda % HORAS.length];
        if (ronda && ronda % HORAS.length === 0) {
          do dia = masDias(dia, 1);
          while (esDomingo(dia));
        }
        const [alumno, tutor] = [uno(alumnos), uno(['ana', 'beto'] as const)];
        const parte = entero(1, 10499);
        const paga = entero(0, 1) ? { efectivo: bs(parte), debe: bs(10500 - parte) } : { debe: '105.00' };
        await s.dictar([{ id: alumno, ...paga }], { ...hora, fecha: dia, tutor });
        // Una clase por venir, para pagarla por adelantado.
        const futura = masDias('2027-04-01', ronda);
        if (ronda % 3 === 0 && !esDomingo(futura)) await s.crear({ fecha: futura, alumnos: [alumno] });
        const abierta = await alguno(
          `SELECT id_declaracion::text AS id FROM contabilidad.declaracion_cobro WHERE estado = 'POR_CONFIRMAR'`,
        );
        if (abierta) anotar('confirmar clase', await s.confirmar(await s.leer(`declaraciones/${abierta.id}`)));
        await Promise.all([1, 2, 3, 4, 5].map(() => uno(operaciones)()));
        if (ronda % 5 === 4) await revisarTodo(`ronda ${ronda}`);
      }

      // Deshacer todo, a la vez y en desorden: lo que hoy no se puede, se puede en la vuelta siguiente.
      const vigente = (tabla: string, id: string) =>
        `SELECT ${id}::text AS id FROM contabilidad.${tabla} r WHERE NOT EXISTS
         (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = r.id_transaccion)`;
      const DESHACER: Array<[consulta: string, ruta: (id: string) => string]> = [
        [`${COBRO} WHERE estado <> 'ANULADO'`, (id) => `cobros/${id}/anular`],
        [
          `SELECT id_rebaja::text AS id FROM contabilidad.rebaja_deuda WHERE estado IN ('POR_AUTORIZAR', 'POR_REVISAR', 'REVISADA')`,
          (id) => `rebajas/${id}/anular`,
        ],
        [
          `SELECT id_transaccion::text AS id FROM contabilidad.castigo_deuda WHERE estado = 'APROBADO'`,
          (id) => `transaccion/${id}/revert`,
        ],
        [vigente('recibo_cobro', 'id_recibo'), (id) => `recibos/${id}/anular`],
        [vigente('devolucion_saldo', 'id_devolucion'), (id) => `devoluciones/${id}/anular`],
        [
          `SELECT id_declaracion::text AS id FROM contabilidad.declaracion_cobro WHERE estado = 'CONFIRMADA'`,
          (id) => `declaraciones/${id}/devolver`,
        ],
      ];
      let quedan: string[] = [];
      for (let vuelta = 0; vuelta < 15; vuelta += 1) {
        quedan = [];
        for (const [consulta, ruta] of DESHACER) {
          for (const { id } of await s.e.sql(consulta)) quedan.push(ruta(id));
        }
        if (!quedan.length) break;
        for (let i = 0; i < quedan.length; i += 5) {
          await Promise.all(
            quedan.slice(i, i + 5).map(async (ruta) => {
              // Los castigos los propuso el primer contador: los deshace el otro.
              const quien = ruta.startsWith('transaccion/') ? s.contador2 : s.contador;
              anotar(`deshacer ${ruta.split('/')[0]}`, await s.contaConCaja(ruta, { motivo }, quien));
            }),
          );
        }
      }
      expect(quedan).toEqual([]);
      await revisarTodo('deshecho todo');
      const enCero: Record<string, string> = {
        'cada cuenta': `SELECT m.id_cuenta, SUM(m.debe - m.haber)::text AS saldo FROM contabilidad.transaccion_movimiento_cuenta m
        JOIN contabilidad.transaccion t USING (id_transaccion) WHERE t.id_usuario_creador IN (${contadores.join()}, ${s.direccion})
       GROUP BY 1 HAVING SUM(m.debe - m.haber) <> 0`,
        'cada QR': `SELECT p.* FROM contabilidad.pago_qr_parte p JOIN contabilidad.cobro_caja c ON c.numero = p.documento`,
        'cada paquete': `SELECT numero FROM contabilidad.paquete_alumno WHERE estado <> 'ANULADO'`,
        'cada producto': `SELECT id_bien FROM inventario.v_stock_bien WHERE id_bien IN (${bienes.join()}) AND cantidad_disponible <> 60`,
        'entre todas las cajas': `SELECT SUM(efectivo) AS efectivo, SUM(qr) AS qr FROM contabilidad.v_movimiento_caja HAVING (SUM(efectivo), SUM(qr)) <> (0, 0)`,
        'ningún interbloqueo': `SELECT deadlocks FROM pg_stat_database WHERE datname = current_database() AND deadlocks > 0`,
      };
      for (const [que, consulta] of Object.entries(enCero)) expect([que, await s.e.sql(consulta)]).toEqual([que, []]);
    },
  );

  it('entre todas pasaron por todo lo que mueve dinero', () => {
    const pasos = ['cobrar', 'reenviar', 'revisar', 'observar', 'corregir', 'anular propio', 'anular', 'rebajar'];
    pasos.push('aprobar rebaja', 'revisar rebaja', 'rechazar rebaja', 'castigar', 'cobrar antes', 'revertir', 'check');
    expect([pasos.filter((paso) => !total[`${paso} ok`]), total]).toEqual([[], total]);
    expect(total['queda debiendo']).toBeGreaterThan(5);
  });
});
