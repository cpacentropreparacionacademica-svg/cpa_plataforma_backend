import type { Response } from 'supertest';
import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Cobros, crearCobros } from './cobros';

jest.setTimeout(900000);

const bs = (centavos: number) => (centavos / 100).toFixed(2);
const HOY = hoyLaPaz();
const HORAS = ['08:00-09:30', '10:00-11:30', '12:00-13:30', '15:00-16:30', '17:00-18:30'];

/** Repite las elecciones, no el orden en que terminan los envíos: eso lo decide la base. */
function azar(semilla: number) {
  let n = semilla;
  const siguiente = () => (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648;
  return {
    entero: (minimo: number, maximo: number) => minimo + Math.floor(siguiente() * (maximo - minimo + 1)),
    uno: <T>(lista: T[]): T => lista[Math.floor(siguiente() * lista.length)],
  };
}

/** Lo que nunca puede pasar, además de lo que ya mira `descuadres`. */
const REGLAS: Record<string, string> = {
  'un pago por QR no se reparte de más': `
    SELECT q.referencia FROM contabilidad.pago_qr q JOIN contabilidad.pago_qr_parte p USING (referencia)
     GROUP BY q.referencia HAVING SUM(p.importe) > q.monto`,
  'cada documento vigente usa de sus QR lo que dice': `
    SELECT x.numero, x.qr, COALESCE(p.importe, 0) AS repartido FROM (
      SELECT numero, CASE WHEN estado = 'ANULADO' THEN 0 ELSE qr END AS qr FROM contabilidad.paquete_alumno
      UNION ALL SELECT r.numero, CASE WHEN EXISTS (SELECT 1 FROM contabilidad.transaccion t WHERE t.id_transaccion_revertida = r.id_transaccion)
                                      THEN 0 ELSE r.qr END FROM contabilidad.recibo_cobro r
      UNION ALL SELECT d.numero, SUM(a.qr) FROM contabilidad.declaracion_cobro d
                  JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version) WHERE d.estado <> 'OBSERVADA' GROUP BY 1) x
      LEFT JOIN (SELECT documento, SUM(importe) AS importe FROM contabilidad.pago_qr_parte GROUP BY 1) p ON p.documento = x.numero
     WHERE x.qr <> COALESCE(p.importe, 0)`,
  'ningún paquete da más horas ni más dinero que el suyo': `
    SELECT numero FROM contabilidad.paquete_alumno
     WHERE reservados + usados + vencidos > minutos OR valor_usado + valor_reservado > precio OR LEAST(reservados, usados, vencidos, valor_usado, valor_reservado) < 0`,
  'ninguna deuda ni saldo a favor cambia de signo': `
    SELECT id_partida FROM contabilidad.partida_abierta WHERE saldo * importe < 0 OR abs(saldo) > abs(importe)`,
  'la caja de cada cajero tiene lo de sus paquetes vigentes': `
    SELECT p.numero, p.efectivo, p.qr FROM contabilidad.paquete_alumno p LEFT JOIN contabilidad.caja_paquete c USING (id_paquete_alumno)
     WHERE p.id_tienda IS NOT NULL GROUP BY p.id_paquete_alumno
    HAVING (COALESCE(SUM(c.efectivo), 0), COALESCE(SUM(c.qr), 0)) <> (CASE WHEN p.estado = 'ANULADO' THEN 0 ELSE p.efectivo END, CASE WHEN p.estado = 'ANULADO' THEN 0 ELSE p.qr END)`,
  'cada cierre de caja cuenta lo que había': `
    SELECT c.id_cierre FROM contabilidad.cierre_caja c LEFT JOIN contabilidad.v_movimiento_caja m ON m.id_cierre = c.id_cierre AND NOT m.posterior
     GROUP BY c.id_cierre HAVING c.efectivo_esperado <> COALESCE(SUM(m.efectivo), 0)`,
};

describe('Varias personas a la vez', () => {
  let s: Cobros;
  let cajeros: number[];
  let catalogo: string;
  afterEach(() => s?.e.cerrar());

  const revisar = async (cuando: string) => {
    const mal: Record<string, unknown> = await descuadres(s.e);
    for (const [regla, consulta] of Object.entries(REGLAS)) {
      const filas = await s.e.sql(consulta);
      if (filas.length) mal[regla] = filas.slice(0, 3);
    }
    expect([cuando, mal]).toEqual([cuando, {}]);
  };
  const ids = async (consulta: string) =>
    (await s.e.sql(`SELECT id::text FROM (${consulta}) x ORDER BY 1`)).map(({ id }) => id as string);

  it.each([7, 1912])('semilla %i: nada se usa dos veces, y deshacer todo lo deja como al empezar', async (semilla) => {
    s = await crearCobros('simultaneas');
    cajeros = [await crearUsuario(s.e, ['CAJERO']), await crearUsuario(s.e, ['CAJERO'])];
    const [{ id }] = await s.e.sql(
      `INSERT INTO servicios_educativos.paquetes_producto_educativo (nombre_paquete, cantidad_horas_paquete, precio_paquete, vigencia_dias)
       VALUES ('Tres horas', 3, 100.01, 2) RETURNING id_paquete::text AS id`,
    );
    catalogo = id;
    const { entero, uno } = azar(semilla);
    const conteo: Record<string, number> = {};
    const anotar = (que: string, { status, body }: Response) => {
      if (status >= 500) throw new Error(`${que} respondió ${status}: ${JSON.stringify(body)}`);
      const resultado = `${que} ${status < 300 ? 'ok' : body.error?.code}`;
      conteo[resultado] = (conteo[resultado] ?? 0) + 1;
      return { ok: status < 300, data: body.data as Fila };
    };
    const contadores = [s.contador, s.contador2];
    /** Pocas referencias para muchos documentos: se disputan los mismos pagos. */
    const qr = (importe: number) => ({ qr: bs(importe), referencia_qr: `QR-${entero(1, 25)}`, qr_total: '150.00' });
    const enParalelo = async (lista: string[], trabajo: (id: string) => Promise<unknown>) => {
      const elegido = lista.length ? uno(lista) : null;
      if (elegido) await Promise.all([trabajo(elegido), trabajo(elegido)]);
    };
    const motivo = 'A la vez';

    const vender = async () => {
      const quien = uno([...cajeros, s.administracion, s.contador2]);
      const parte = entero(0, 10001);
      const pago = entero(0, 1)
        ? { ...qr(parte), efectivo: bs(10001 - parte) }
        : { efectivo: bs(parte), debe: bs(10001 - parte) };
      const fecha = cajeros.includes(quien) ? { fecha: HOY } : {};
      const cuerpo = { id_estudiante: uno(s.alumnos), id_paquete: catalogo, es_otra: true, ...pago, ...fecha };
      anotar('vender', await s.conta('paquetes', cuerpo, quien));
    };
    const operaciones: Array<() => Promise<unknown>> = [
      ...[vender, vender],
      async () =>
        enParalelo(
          await ids(`SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno WHERE estado = 'POR_CONFIRMAR'`),
          async (paquete) => {
            const fila = await s.leer(`paquetes/${paquete}`);
            anotar('confirmar paquete', await s.confirmarPaquete(fila, {}, uno(contadores)));
          },
        ),
      async () =>
        enParalelo(
          await ids(`SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno WHERE estado = 'POR_CONFIRMAR'`),
          async (paquete) => {
            anotar('retirar', await s.conta(`paquetes/${paquete}/retirar`, { motivo }, s.administracion));
          },
        ),
      async () =>
        enParalelo(
          await ids(`SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno WHERE estado = 'VIGENTE'`),
          async (paquete) => {
            anotar('anular paquete', await s.contaConCaja(`paquetes/${paquete}/anular`, { motivo }));
          },
        ),
      async () =>
        enParalelo(
          await ids(`SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno
                      WHERE estado = 'VIGENTE' AND vence < servicios_educativos.fn_agenda_ahora()::date`),
          async (paquete) => {
            if (entero(0, 1)) anotar('vencer', await s.conta('paquetes/vencer', { paquetes: [paquete] }));
            else anotar('prorrogar', await s.conta(`paquetes/${paquete}/prorrogar`, { vence: '2027-12-31', motivo }));
          },
        ),
      ...[0, 1, 2].map(
        () => async () =>
          enParalelo(
            await ids(`SELECT id_declaracion AS id FROM contabilidad.declaracion_cobro WHERE estado = 'POR_CONFIRMAR'`),
            async (declaracion) => {
              const fila = await s.leer(`declaraciones/${declaracion}`);
              const [alumno] = fila.alumnos as Fila[];
              const usa = Math.min(Number(alumno.saldo_a_favor_disponible), Number(alumno.debe)) * 100;
              if (usa > 0 && entero(0, 1)) {
                const cuerpo = {
                  version_fila: fila.version_fila,
                  id_estudiante: alumno.id,
                  importe: bs(entero(1, Math.round(usa))),
                };
                anotar('usar saldo', await s.conta(`declaraciones/${declaracion}/saldo-a-favor`, cuerpo));
              } else anotar('confirmar', await s.confirmar(fila, {}, uno(contadores)));
            },
          ),
      ),
      async () =>
        enParalelo(
          await ids(`SELECT id_declaracion AS id FROM contabilidad.declaracion_cobro WHERE estado = 'CONFIRMADA'`),
          async (declaracion) => {
            anotar('devolver', await s.conta(`declaraciones/${declaracion}/devolver`, { motivo }));
          },
        ),
      async () => {
        const alumno = uno(s.alumnos);
        const { saldo } = await s.leer(`deudas/${alumno}`);
        const debe = Math.round(Number(saldo) * 100);
        const importe = debe > 0 ? entero(1, debe) : 100;
        const pago = entero(0, 1)
          ? { ...qr(Math.min(importe, 15000)) }
          : { efectivo: bs(debe + 3000), queda_a_favor: '30.00' };
        await Promise.all(
          [0, 1].map(async () =>
            anotar('cobrar', await s.conta(`deudas/${alumno}/cobros`, { es_otra: true, ...pago })),
          ),
        );
      },
      async () => {
        const alumno = uno(s.alumnos);
        const { saldo_a_favor } = await s.leer(`deudas/${alumno}`);
        const cuerpo = { importe: saldo_a_favor.disponible, motivo, es_otra: true };
        if (Number(saldo_a_favor.disponible) > 0)
          await Promise.all(
            [0, 1].map(async () =>
              anotar('devolver saldo', await s.contaConCaja(`deudas/${alumno}/devoluciones`, cuerpo)),
            ),
          );
      },
      async () =>
        enParalelo(await ids(`SELECT id_recibo AS id FROM contabilidad.recibo_cobro`), async (recibo) => {
          anotar('anular recibo', await s.conta(`recibos/${recibo}/anular`, { motivo }));
        }),
      async () => {
        const tutor = uno([s.tutorAna, s.tutorBeto]);
        const [{ hoy }] = await s.e.sql(`SELECT servicios_educativos.fn_agenda_ahora()::date::text AS hoy`);
        const pagar = async () => {
          const lista = anotar(
            'preparar',
            await s.conta('liquidaciones', { id_tutor: tutor, desde: '2027-03-01', hasta: hoy }),
          );
          if (!lista.ok) return;
          const { id: numero, version_fila } = lista.data;
          const aprobada = anotar('aprobar', await s.conta(`liquidaciones/${numero}/aprobar`, { version_fila }));
          if (!aprobada.ok) return;
          const cuerpo = { version_fila: aprobada.data.version_fila, medio: 'EFECTIVO', descuento_faltantes: '0' };
          await Promise.all(
            [0, 1].map(async () => anotar('pagar', await s.conta(`liquidaciones/${numero}/pagar`, cuerpo))),
          );
        };
        await Promise.all([pagar(), pagar()]);
      },
      async () => {
        const quien = uno(cajeros);
        const sesion = { usuario: quien, clave: clave() };
        const { cajas } = await s.e.ok('get', `caja/cierres/dia?fecha=${HOY}`, undefined, sesion);
        const cuerpo = { fecha: HOY, efectivo_contado: Math.max(Number(cajas[0]?.efectivo ?? 0), 0) };
        anotar('cerrar caja', await s.e.llamar('post', 'caja/cierres', cuerpo, sesion));
      },
      async () =>
        enParalelo(
          await ids(
            `SELECT id_transaccion AS id FROM contabilidad.transaccion WHERE id_transaccion_revertida IS NULL AND id_usuario_creador IN (${contadores.join()})`,
          ),
          async (asiento) => anotar('revertir', await s.contaConCaja(`transaccion/${asiento}/revert`, { motivo })),
        ),
    ];

    let dia = '2027-03-01';
    for (let ronda = 0; ronda < 40; ronda += 1) {
      const [inicio, fin] = HORAS[ronda % HORAS.length].split('-');
      if (ronda && ronda % HORAS.length === 0) {
        do dia = new Date(Date.parse(`${dia}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
        while (new Date(`${dia}T00:00:00Z`).getUTCDay() === 0);
      }
      const tutor = uno(['ana', 'beto'] as const);
      const alumno = uno(s.alumnos);
      const parte = entero(0, 10500);
      const pagos = [
        { id: alumno, minutos_paquete: 90 },
        { id: alumno, efectivo: bs(parte), debe: bs(10500 - parte) },
        { id: alumno, ...qr(Math.max(parte, 1)), debe: bs(10500 - Math.max(parte, 1)) },
      ];
      const primero = uno(pagos);
      await s.dictar([primero], {
        ...{ fecha: dia, inicio, fin, tutor },
        soloCerrar: async (cerrar) => {
          const respuesta = await cerrar();
          anotar('cerrar', respuesta);
          if (respuesta.status === 200) return;
          for (const llave of Object.keys(primero)) delete (primero as Fila)[llave];
          Object.assign(primero, { id: alumno, debe: '105.00' });
          anotar('cerrar', await cerrar());
        },
      });
      await Promise.all([1, 2, 3, 4, 5].map(() => uno(operaciones)()));
      if (ronda % 5 === 4) await revisar(`ronda ${ronda}`);
    }
    await revisar('al terminar');

    // Deshacer todo, en un orden cualquiera y a la vez: lo que hoy no se puede, se puede después.
    for (let vuelta = 0; vuelta < 12; vuelta += 1) {
      const vigentes = [
        ...(
          await ids(
            `SELECT id_recibo AS id FROM contabilidad.recibo_cobro r WHERE NOT EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = r.id_transaccion)`,
          )
        ).map((n) => `recibos/${n}/anular`),
        ...(
          await ids(
            `SELECT id_devolucion AS id FROM contabilidad.devolucion_saldo r WHERE NOT EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = r.id_transaccion)`,
          )
        ).map((n) => `devoluciones/${n}/anular`),
        ...(
          await ids(
            `SELECT id_pago_tutor AS id FROM contabilidad.pago_tutor WHERE estado_pago <> 'ANULADO' AND numero IS NOT NULL`,
          )
        ).map((n) => `liquidaciones/${n}/anular`),
        ...(
          await ids(`SELECT id_declaracion AS id FROM contabilidad.declaracion_cobro WHERE estado = 'CONFIRMADA'`)
        ).map((n) => `declaraciones/${n}/devolver`),
        ...(await ids(`SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno WHERE estado <> 'ANULADO'`)).map(
          (n) => `paquetes/${n}/anular`,
        ),
        ...(
          await ids(`SELECT k.id_transaccion AS id FROM contabilidad.paquete_movimiento k WHERE k.tipo = 'VENCIMIENTO' AND k.id_transaccion IS NOT NULL
                          AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = k.id_transaccion)`)
        ).map((n) => `transaccion/${n}/revert`),
      ].sort(() => entero(0, 2) - 1);
      while (vigentes.length)
        await Promise.all(
          vigentes
            .splice(0, 5)
            .map(async (ruta) => anotar(`deshacer ${ruta.split('/')[0]}`, await s.contaConCaja(ruta, { motivo }))),
        );
      // Las clases sueltan sus horas, su QR y su saldo: todas quedan debiendo.
      const abiertas = await s.e.sql(
        `SELECT DISTINCT d.id_declaracion AS id, d.id_cita, d.version_registro AS version_fila, d.estado, t.id_persona AS tutor FROM contabilidad.declaracion_cobro d
           JOIN persona.persona_tutor t USING (id_tutor) JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
          WHERE d.estado IN ('POR_CONFIRMAR', 'OBSERVADA') AND a.debe < 105`,
      );
      for (const { id: declaracion, id_cita, version_fila, estado, tutor } of abiertas) {
        if (estado === 'POR_CONFIRMAR')
          anotar('observar', await s.conta(`declaraciones/${declaracion}/observar`, { version_fila, motivo }));
        const sesion = { usuario: s.coordinacion, clave: clave() };
        const cita = await s.e.ok('get', `agenda/citas/${id_cita}`, undefined, sesion);
        const alumnos = cita.alumnos.map(({ id: uno_ }: Fila) => ({ id: uno_, falta: false, debe: '105.00' }));
        const cuerpo = { version: cita.version, alumnos, motivo_en_lugar: `Por ${tutor}` };
        anotar('corregir', await s.e.llamar('post', `agenda/citas/${id_cita}/corregir`, cuerpo, sesion));
      }
      if (!abiertas.length && vuelta > 2) break;
    }
    await revisar('deshecho todo');
    console.info(JSON.stringify(conteo, null, 1));
    const quedan = await s.e.sql(
      `SELECT m.id_cuenta, SUM(m.debe - m.haber)::text AS saldo FROM contabilidad.transaccion_movimiento_cuenta m
         JOIN contabilidad.transaccion t USING (id_transaccion)
        WHERE t.id_usuario_creador IN (${contadores.join()}) GROUP BY 1 HAVING SUM(m.debe - m.haber) <> 0`,
    );
    expect(quedan).toEqual([]);
    expect(await s.e.sql(`SELECT * FROM contabilidad.pago_qr_parte WHERE importe <> 0`)).toEqual([]);
    expect(await s.e.sql(`SELECT numero FROM contabilidad.paquete_alumno WHERE estado <> 'ANULADO'`)).toEqual([]);
    expect(
      await s.e.sql(`SELECT id_partida FROM contabilidad.partida_abierta WHERE saldo <> 0 AND fecha >= '2026-12-01'`),
    ).toEqual([]);
    expect(
      await s.e.sql(`SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`),
    ).toEqual([{ n: 0 }]);
  });
});
