import type { Response } from 'supertest';
import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { REGLAS } from './reglas';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(1800000);

const PASOS = Number(process.env.PASOS ?? 90);
const SEMILLAS = (process.env.SEMILLAS ?? '1,2,3').split(',').map(Number);
const DIA = 86_400_000;
const motivo = 'Al azar';

const bs = (centavos: number) => (centavos / 100).toFixed(2);
const cts = (importe: string) => Math.round(Number(importe) * 100);
const iso = (dia: number) => new Date(dia).toISOString().slice(0, 10);
const esDomingo = (dia: number) => new Date(dia).getUTCDay() === 0;

function azar(semilla: number) {
  let n = semilla;
  const siguiente = () => {
    n = (n + 0x6d2b79f5) | 0;
    let t = Math.imul(n ^ (n >>> 15), 1 | n);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    entero: (minimo: number, maximo: number) => minimo + Math.floor(siguiente() * (maximo - minimo + 1)),
    uno: <T>(lista: T[]): T => lista[Math.floor(siguiente() * lista.length)],
  };
}

const COBRO = `SELECT id_cobro::text AS id, id_estudiante::text AS alumno, id_usuario_creador::int AS quien, version_registro AS version_fila, qr > 0 AND id_estudiante IS NOT NULL AS por_qr
  FROM contabilidad.cobro_caja`;
const DECLARACION = `SELECT id_declaracion::text AS id FROM contabilidad.declaracion_cobro`;
const DEUDA = `SELECT id_partida::text AS id, id_estudiante::text AS alumno,
    ((saldo - contabilidad.fn_apartado_partida(id_partida)) * 100)::int AS libre FROM contabilidad.partida_abierta
  WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND saldo > contabilidad.fn_apartado_partida(id_partida)`;
const vigente = (tabla: string, id: string) => `SELECT ${id}::text AS id FROM contabilidad.${tabla} r
  WHERE NOT EXISTS (SELECT 1 FROM contabilidad.transaccion x WHERE x.id_transaccion_revertida = r.id_transaccion)`;

/**
 * De a un paso, todo mezclado: cobros, checks, clases, paquetes, rebajas, castigos y las rutas de antes. Tras
 * cada paso se miran los libros y las reglas; al final se deshace todo y no queda nada.
 */
it.each(SEMILLAS)('semilla %i: lo prometido en caja se cumple y nada queda sin su dinero', async (semilla) => {
  const s: Ventanilla = await abrirVentanilla('cobro_azar');
  const { entero, uno } = azar(semilla * 7919);
  const diario: string[] = [];
  const total: Record<string, number> = {};
  const anotar = (que: string, { status, body }: Response): Fila | null => {
    const resultado = `${que} ${status < 300 ? 'ok' : body.error?.code}`;
    diario.push(resultado);
    total[resultado] = (total[resultado] ?? 0) + 1;
    if (status >= 500) throw new Error(`${que} respondió ${status}: ${JSON.stringify(body)}`);
    return status < 300 ? body.data : null;
  };
  const revisarTodo = async (cuando: string) => {
    const mal: Record<string, unknown> = await descuadres(s.e);
    for (const [regla, consulta] of Object.entries(REGLAS)) {
      const filas = await s.e.sql(consulta);
      if (filas.length) mal[regla] = filas.slice(0, 3);
    }
    const ultimos = Object.keys(mal).length ? diario.slice(-12) : [];
    expect([cuando, mal, ultimos]).toEqual([cuando, {}, []]);
  };
  const alguno = async (consulta: string): Promise<Fila | null> => {
    const lista = await s.e.sql(`SELECT * FROM (${consulta}) x ORDER BY id::bigint`);
    return lista.length ? uno(lista) : null;
  };

  const bienes = [await s.producto(40), await s.producto(40, { metodo_valuacion: 'PEPS', precio_referencia: 7.35 })];
  const paquetes = [await s.paquete(2, 100.01), await s.paquete(1, 33.33), await s.paquete(3, 77)];
  await s.e.sql(`UPDATE servicios_educativos.paquetes_producto_educativo SET vigencia_dias = 3 WHERE id_paquete = $1`, [
    paquetes[1],
  ]);
  const alumnos = s.alumnos.slice(0, 2);
  const cajeros = [s.cajero, s.cajero2, s.contador2];
  const otro = (quien: number) => (quien === s.contador2 ? s.contador : uno([s.contador, s.contador2]));
  let dia = Date.UTC(2027, 2, 1);
  const ahora = () => s.reloj(`${iso(dia)}T${HORAS[0].inicio}:00`);
  const coordina = () => ({ usuario: s.coordinacion, clave: clave() });
  const ensena = (tutor: string) => ({ usuario: tutor === s.tutorAna ? s.ana : s.beto, clave: clave() });

  const renglonesDe = (vista: Fila): Fila[] => {
    const renglones: Fila[] = [];
    for (const { id_partida, saldo, rebaja_maxima } of vista.pendientes) {
      const libre = cts(saldo);
      if (!libre || !entero(0, 2)) continue;
      const importe = entero(0, 1) ? libre : entero(1, libre);
      const rebaja = entero(0, 1) ? 0 : entero(1, cts(rebaja_maxima) + 200);
      renglones.push({
        ...{ tipo: 'DEUDA', id_partida, importe: bs(importe) },
        ...(rebaja && importe + rebaja <= libre ? { rebaja: { importe: bs(rebaja), motivo } } : {}),
      });
    }
    for (const { id_cita, por_pagar, precio } of vista.clases) {
      const falta = cts(por_pagar);
      expect(falta >= 0 && falta <= cts(precio)).toBe(true);
      if (falta && entero(0, 1)) {
        renglones.push({ tipo: 'CLASE', id_cita, importe: bs(entero(0, 1) ? falta : entero(1, falta)) });
      }
    }
    for (const { id, por_pagar, debe } of vista.por_confirmar) {
      const falta = cts(por_pagar);
      expect(falta >= 0 && falta <= cts(debe)).toBe(true);
      if (falta && entero(0, 1)) {
        const importe = bs(entero(0, 1) ? falta : entero(1, falta));
        renglones.push({ tipo: 'POR_CONFIRMAR', id_declaracion: id, importe });
      }
    }
    for (const { id, saldo } of vista.castigadas) {
      if (entero(0, 1)) renglones.push({ tipo: 'CASTIGADA', id_castigo: id, importe: bs(entero(1, cts(saldo))) });
    }
    if (!renglones.some(({ tipo }) => tipo === 'CLASE') && !entero(0, 2)) {
      renglones.push({ tipo: 'PAQUETE', id_paquete: uno(paquetes) });
      if (!entero(0, 4)) renglones.push({ tipo: 'PAQUETE', id_paquete: uno(paquetes) });
    }
    if (!entero(0, 2)) {
      renglones.push({ tipo: 'PRODUCTO', id_bien: uno(bienes), cantidad: String(uno([1, 2, 1.5, 0.333])) });
    }
    if (!renglones.length || !entero(0, 4)) renglones.push({ tipo: 'ANTICIPO', importe: bs(entero(1, 9000)) });
    return renglones;
  };
  /** Paga con lo que haya: saldo, QR repartido, efectivo con vuelto, algo de más o debiendo del paquete. */
  const cobroPara = async (alumno: string, quien: number): Promise<Fila | null> => {
    const vista = await s.verCaja(`cobrar/alumnos/${alumno}`, quien);
    const renglones = renglonesDe(vista);
    const { status, body } = await s.previa({ id_estudiante: alumno, renglones }, quien);
    if (status !== 200) {
      anotar('previa', { status, body } as Response);
      return null;
    }
    const suma = (tipo: string) =>
      body.data.renglones
        .filter((renglon: Fila) => renglon.tipo === tipo)
        .reduce((t: number, { importe }: Fila) => t + cts(importe), 0);
    const porPagar = cts(body.data.total);
    const saldo = Math.min(cts(vista.saldo_a_favor.disponible), porPagar - suma('ANTICIPO'));
    const aFavor = saldo > 0 && entero(0, 1) ? entero(1, saldo) : 0;
    const debe = suma('PAQUETE') && entero(0, 1) ? entero(0, Math.min(suma('PAQUETE'), porPagar - aFavor)) : 0;
    const qr = entero(0, 1) ? entero(0, Math.min(porPagar - aFavor - debe, 15000)) : 0;
    const queda = !aFavor && !debe && !entero(0, 4) ? entero(1, 2000) : 0;
    const efectivo = porPagar - aFavor - debe - qr + queda;
    const vuelto = efectivo && !debe && entero(0, 1) ? entero(0, 5000) : 0;
    return {
      ...{ id_estudiante: alumno, renglones, saldo_a_favor: bs(aFavor), debe: bs(debe), queda_a_favor: bs(queda) },
      ...{ qr: bs(qr), efectivo: bs(efectivo + vuelto) },
      ...(qr ? { referencia_qr: `QR-${entero(1, 12)}`, qr_total: '150.00' } : {}),
    };
  };

  /** La primera por fecha: lo que caja dice de ella es lo que se puede declarar, tal cual. */
  const cerrarUna = async () => {
    const [cita] = await s.e.sql(
      `SELECT c.id_cita::text AS id, c.id_tutor::text AS tutor, c.version_registro AS version, to_char(c.inicio, 'YYYY-MM-DD"T"HH24:MI:SS') AS inicio,
              to_char(c.fin, 'YYYY-MM-DD"T"HH24:MI:SS') AS fin, ARRAY(SELECT a.id_estudiante::text FROM servicios_educativos.cita_estudiante a
                WHERE a.id_cita = c.id_cita AND a.estado <> 'RETIRADO' ORDER BY a.id_cita_estudiante) AS alumnos
         FROM servicios_educativos.cita c WHERE c.estado = 'PROGRAMADA' AND c.estado_registro = 'Activo' ORDER BY c.inicio, c.id_cita LIMIT 1`,
    );
    if (!cita) return;
    const vistas: Fila[] = [];
    for (const alumno of cita.alumnos) {
      const { clases } = await s.verCaja(`cobrar/alumnos/${alumno}`);
      const clase = clases.find(({ id_cita }: Fila) => id_cita === cita.id);
      expect([diario.slice(-3), clase]).toEqual([diario.slice(-3), expect.objectContaining({ id_cita: cita.id })]);
      vistas.push(clase);
    }
    await s.reloj(cita.inicio);
    const inicia = await s.e.llamar(
      'post',
      `tutor/citas/${cita.id}/iniciar`,
      { version: cita.version },
      ensena(cita.tutor),
    );
    if (!anotar('iniciar', inicia)) {
      const cuerpo = { version: cita.version, motivo: 'AVISO_ALUMNO' };
      anotar('cancelar', await s.e.llamar('post', `agenda/citas/${cita.id}/cancelar`, cuerpo, coordina()));
      return ahora();
    }
    await s.reloj(cita.fin);
    const cerrar = (lineas: Fila[]) =>
      s.e.llamar(
        'post',
        `tutor/citas/${cita.id}/cerrar`,
        { version: cita.version + 1, alumnos: lineas },
        ensena(cita.tutor),
      );
    const prometido = vistas.map(({ cubierta_minutos, pagado, precio, por_pagar }, i) => ({
      ...{
        id: cita.alumnos[i],
        falta: false,
        minutos_paquete: cubierta_minutos,
        saldo_a_favor: bs(Math.min(cts(pagado), cts(precio))),
      },
      debe: por_pagar,
    }));
    const observados = await s.e.sql(
      `SELECT 1 FROM contabilidad.paquete_alumno WHERE estado = 'OBSERVADO' AND id_estudiante = ANY ($1::bigint[])`,
      [cita.alumnos],
    );
    const respuesta = await cerrar(prometido);
    if (!anotar('cerrar clase', respuesta)) {
      // Con el paquete observado las horas se guardan, pero nadie las usa hasta que se corrija.
      const { code } = respuesta.body.error;
      const pasa = observados.length > 0 && code === 'SALDO_PAQUETE_INSUFICIENTE';
      expect([pasa, code, prometido, vistas]).toEqual([true, code, prometido, vistas]);
      const debiendo = vistas.map(({ precio }, i) => ({ id: cita.alumnos[i], falta: false, debe: precio }));
      expect(anotar('cerrar debiendo', await cerrar(debiendo))).not.toBeNull();
    }
    await ahora();
  };

  let ultima: string | null = null;
  /** Otro tutor, otra duración, otros alumnos, otro día o una rebaja, a una clase que puede estar ya pagada. */
  const cambiarUna = async () => {
    const cita = await alguno(
      `SELECT c.id_cita::text AS id, c.version_registro AS version, c.id_tutor::text AS tutor, to_char(c.inicio, 'HH24') AS hora,
              a.id_estudiante::text AS alumno, a.precio FROM servicios_educativos.cita c JOIN servicios_educativos.cita_estudiante a USING (id_cita)
        WHERE c.estado = 'PROGRAMADA' AND c.estado_registro = 'Activo' AND a.estado <> 'RETIRADO'`,
    );
    if (!cita) return;
    const total_acordado = bs(entero(Math.ceil(cts(cita.precio) * 0.8), cts(cita.precio)));
    const que = uno<Fila>([
      { id_tutor: cita.tutor === s.tutorAna ? s.tutorBeto : s.tutorAna },
      { hora_fin: `${String(Number(cita.hora) + entero(1, 2)).padStart(2, '0')}:${uno(['30', '45'])}` },
      { alumnos: [uno(alumnos)] },
      { alumnos },
      { fecha: iso(dia + DIA * entero(0, 6)) },
      { acuerdos: [{ id_estudiante: cita.alumno, total_acordado, motivo_rebaja: 'PROMOCION' }] },
    ]);
    const cuerpo = { version: cita.version, cambios: que };
    const hecho = await s.e.llamar('patch', `agenda/citas/${cita.id}`, cuerpo, coordina());
    ultima = anotar(`cambiar ${Object.keys(que)[0]}`, hecho)?.operacion?.id ?? ultima;
  };

  let propios = 0;
  const operaciones: Array<[veces: number, () => Promise<unknown>]> = [
    [
      6,
      async () => {
        const quien = uno(cajeros);
        const cuerpo = await cobroPara(uno(alumnos), quien);
        if (cuerpo) anotar('cobrar', await s.cobrar({ ...cuerpo, es_otra: true }, quien));
      },
    ],
    [
      1,
      async () => {
        const renglones = [{ tipo: 'PRODUCTO', id_bien: uno(bienes), cantidad: '1' }];
        anotar('vender producto', await s.cobrar({ renglones, efectivo: '50.00', es_otra: true }, uno(cajeros)));
      },
    ],
    [
      4,
      async () => {
        const cobro = await alguno(`${COBRO} WHERE estado = 'POR_REVISAR'`);
        if (cobro) anotar('revisar', await s.revisar(cobro.id, {}, otro(cobro.quien)));
      },
    ],
    [
      1,
      async () => {
        const cobro = await alguno(`${COBRO} WHERE estado = 'POR_REVISAR'`);
        if (cobro) anotar('observar', await s.conta(`cobros/${cobro.id}/observar`, { motivo }, otro(cobro.quien)));
      },
    ],
    [
      2,
      async () => {
        const cobro = await alguno(
          `${COBRO} WHERE estado IN ('POR_REVISAR', 'OBSERVADO') AND id_estudiante IS NOT NULL`,
        );
        const cuerpo = cobro && (await cobroPara(cobro.alumno, cobro.quien));
        if (!cuerpo) return;
        const { id, version_fila, quien } = cobro;
        anotar('corregir', await s.caja(`cobros/${id}/corregir`, { ...cuerpo, version_fila }, quien));
      },
    ],
    [
      2,
      async () => {
        const cobro = await alguno(`${COBRO} WHERE estado IN ('POR_REVISAR', 'OBSERVADO')`);
        if (!cobro) return;
        const { id, version_fila, quien, por_qr } = cobro;
        const cuerpo = { motivo, version_fila, ...(por_qr && entero(0, 2) && { qr_a_favor: true }) };
        anotar('anular propio', await s.caja(`cobros/${id}/anular`, cuerpo, quien));
      },
    ],
    [
      2,
      async () => {
        const aFavor = !entero(0, 1);
        const suelto = ` AND id_estudiante IS NOT NULL AND qr > 0`;
        const cobro = await alguno(`${COBRO} WHERE estado = 'REVISADO'${aFavor ? suelto : ''}`);
        const cuerpo = { motivo, ...(aFavor && { qr_a_favor: true }) };
        const que = cuerpo.qr_a_favor ? 'anular y dejar el QR a favor' : 'anular';
        if (cobro) anotar(que, await s.contaConCaja(`cobros/${cobro.id}/anular`, cuerpo, otro(cobro.quien)));
      },
    ],
    [
      2,
      // Quien registró un QR no da el check al cobro que nace al anularlo, ni quien lo anuló.
      async () => {
        const importe = bs(entero(1, 9000));
        const renglones = [{ tipo: 'ANTICIPO', importe }];
        const pago = { qr: importe, referencia_qr: `QR-PROPIO-${(propios += 1)}`, es_otra: true };
        const cobro = anotar(
          'cobrar un QR',
          await s.cobrar({ id_estudiante: uno(alumnos), renglones, ...pago }, s.contador2),
        );
        if (!cobro) return;
        if (entero(0, 1)) anotar('revisar ese QR', await s.revisar(cobro.id));
        const anula = { motivo, qr_a_favor: true };
        const anulado = await s.conta(`cobros/${cobro.id}/anular`, anula);
        if (!anotar('dejar ese QR a favor', anulado)) return;
        const [nace] = await s.e.sql(
          `SELECT id_cobro::text AS id FROM contabilidad.cobro_caja WHERE observacion LIKE '%' || $1 AND estado = 'POR_REVISAR'`,
          [cobro.numero],
        );
        for (const quien of [s.contador2, s.contador]) {
          const { status, body } = await s.revisar(nace.id, {}, quien);
          expect([status, body.error?.code]).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
        }
        diario.push('check negado a quien lo registró');
      },
    ],
    [
      2,
      async () => {
        // Se fue quien lo cobró: lo corrige contabilidad. Después vuelve, para seguir cobrando.
        const cobro = await alguno(
          `${COBRO} WHERE estado = 'OBSERVADO' AND id_estudiante IS NOT NULL AND id_usuario_creador IN (${s.cajero}, ${s.cajero2})`,
        );
        const cuerpo = cobro && (await cobroPara(cobro.alumno, cobro.quien));
        if (!cuerpo) return;
        const pasa = (estado: string) =>
          s.e.sql(`UPDATE persona.persona_usuario SET estado_registro = $2 WHERE id_persona = $1`, [
            cobro.quien,
            estado,
          ]);
        await pasa('Inactivo');
        const { id, version_fila } = cobro;
        const corrige = { ...cuerpo, motivo, version_fila };
        anotar('corregir lo de quien se fue', await s.caja(`cobros/${id}/corregir`, corrige, s.contador));
        await pasa('Activo');
      },
    ],
    [
      3,
      async () => {
        const paquete = await alguno(
          `SELECT id_paquete_alumno::text AS id FROM contabilidad.paquete_alumno WHERE estado NOT IN ('ANULADO', 'POR_CONFIRMAR', 'OBSERVADO')`,
        );
        if (!paquete) return;
        anotar('pedir horas a favor', await s.conta('horas-a-favor', { id_paquete: paquete.id, motivo }));
      },
    ],
    [
      3,
      // De punta a punta: se paga, se rebaja o se castiga lo que debe por un paquete, y se entregan sus horas.
      async () => {
        const deuda = await alguno(
          `SELECT q.id_paquete_alumno::text AS id, q.id_estudiante::text AS alumno, d.id_partida::text,
                  ((d.saldo - contabilidad.fn_apartado_partida(d.id_partida)) * 100)::int AS libre
             FROM contabilidad.paquete_alumno q CROSS JOIN LATERAL contabilidad.fn_deuda_de_paquete(q.id_paquete_alumno) d
            WHERE q.estado = 'VIGENTE' AND d.saldo > contabilidad.fn_apartado_partida(d.id_partida)`,
        );
        if (!deuda) return;
        const { id, alumno, id_partida } = deuda;
        const importe = bs(entero(0, 1) ? deuda.libre : entero(1, deuda.libre));
        const como = entero(0, 2);
        if (como === 0) {
          const renglones = [{ tipo: 'DEUDA', id_partida, importe }];
          const cuerpo = { id_estudiante: alumno, renglones, efectivo: importe, es_otra: true };
          const cobro = anotar('pagar un paquete', await s.cobrar(cuerpo));
          if (cobro && entero(0, 3)) anotar('revisar su pago', await s.revisar(cobro.id));
        } else if (como === 1) {
          const rebaja = anotar('rebajar un paquete', await s.caja('rebajas', { id_partida, importe, motivo }));
          if (rebaja?.estado === 'POR_AUTORIZAR') {
            anotar(
              'autorizar su rebaja',
              await s.conta(`rebajas/${rebaja.id}/aprobar`, { version_fila: rebaja.version_fila }, s.direccion),
            );
          }
          if (rebaja) {
            const { version_fila } = await s.leer(`rebajas/${rebaja.id}`);
            anotar('revisar su rebaja', await s.conta(`rebajas/${rebaja.id}/revisar`, { version_fila }));
          }
        } else {
          const cuerpo = { id_estudiante: alumno, partidas: [{ id_partida, importe }], motivo };
          const castigo = anotar('castigar un paquete', await s.conta('castigos', cuerpo));
          if (castigo) anotar('aprobar su castigo', await s.conta(`castigos/${castigo.id}/aprobar`, {}, s.direccion));
        }
        const { previsto } = await s.leer(`paquetes/${id}`);
        const pedida = await s.conta('horas-a-favor', { id_paquete: id, motivo });
        const horas = anotar('entregar sus horas', pedida);
        const pendientes = pedida.body.error?.pendientes;
        expect(horas ? horas.previsto : (pendientes ?? null)).toEqual(pendientes ? previsto.pendientes : previsto);
        if (!horas) return;
        const cuerpo = { version_fila: horas.version_fila };
        anotar('aprobar su entrega', await s.conta(`horas-a-favor/${horas.id}/aprobar`, cuerpo, s.contador2));
      },
    ],
    [
      2,
      // Deshacer el cobro, la rebaja o el castigo con el que contaron unas horas que ya pasaron a favor.
      async () => {
        const respaldo = await alguno(
          `SELECT DISTINCT a.id_transaccion::text AS id FROM contabilidad.horas_a_favor h
             CROSS JOIN LATERAL contabilidad.fn_deuda_de_paquete(h.id_paquete_alumno) d JOIN contabilidad.partida_aplicacion a USING (id_partida)
            WHERE h.estado = 'APROBADO' AND a.importe > 0 AND a.id_transaccion <> h.id_transaccion
              AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion t WHERE t.id_transaccion_revertida = a.id_transaccion)`,
        );
        if (!respaldo) return;
        const ruta = `transaccion/${respaldo.id}/revert`;
        anotar('deshacer lo que respalda', await s.contaConCaja(ruta, { motivo }, s.contador2));
      },
    ],
    [
      2,
      async () => {
        const horas = await alguno(
          `SELECT id_horas_a_favor::text AS id FROM contabilidad.horas_a_favor WHERE estado = 'PROPUESTO'`,
        );
        if (!horas) return;
        const { version_fila } = await s.leer(`horas-a-favor/${horas.id}`);
        const paso = entero(0, 3) ? 'aprobar' : 'rechazar';
        const cuerpo = paso === 'aprobar' ? { version_fila } : { version_fila, motivo };
        anotar(`${paso} horas a favor`, await s.conta(`horas-a-favor/${horas.id}/${paso}`, cuerpo, s.contador2));
      },
    ],
    [
      4,
      async () => {
        let fecha = dia + DIA * entero(0, 6);
        while (esDomingo(fecha)) fecha += DIA;
        const { inicio, fin } = uno(HORAS);
        const cita = s.cita({
          ...{ fecha: iso(fecha), hora_inicio: inicio, hora_fin: fin },
          alumnos: entero(0, 3) ? [uno(alumnos)] : alumnos,
        });
        anotar('agendar', await s.e.llamar('post', 'agenda/citas', cita, { usuario: s.coordinacion }));
      },
    ],
    [4, cerrarUna],
    [
      4,
      async () => {
        const clase = await alguno(`${DECLARACION} WHERE estado = 'POR_CONFIRMAR'`);
        if (!clase) return;
        const antes = await s.leer(`declaraciones/${clase.id}`);
        const hecha = anotar('confirmar clase', await s.confirmar(antes));
        // Solo queda como deuda lo que nadie había pagado en caja.
        const falta = (filas: Fila[]) => filas.map((a) => cts(a.debe) - cts(a.pagado_en_caja));
        if (hecha) expect(falta(hecha.alumnos)).toEqual(falta(antes.alumnos));
      },
    ],
    [
      1,
      async () => {
        const clase = await alguno(`${DECLARACION} WHERE estado = 'CONFIRMADA'`);
        if (clase) anotar('devolver clase', await s.conta(`declaraciones/${clase.id}/devolver`, { motivo }));
      },
    ],
    [
      1,
      async () => {
        const cita = await alguno(
          `SELECT id_cita::text AS id, version_registro AS version FROM servicios_educativos.cita WHERE estado = 'PROGRAMADA' AND estado_registro = 'Activo'`,
        );
        if (!cita) return;
        const cuerpo = { version: cita.version, motivo: 'AVISO_ALUMNO' };
        const hecho = await s.e.llamar('post', `agenda/citas/${cita.id}/cancelar`, cuerpo, coordina());
        ultima = anotar('cancelar', hecho)?.operacion.id ?? ultima;
      },
    ],
    [5, cambiarUna],
    [
      3,
      async () => {
        if (!ultima) return;
        const ruta = `agenda/operaciones/${ultima}/deshacer`;
        ultima = null;
        anotar('deshacer en agenda', await s.e.llamar('post', ruta, undefined, coordina()));
      },
    ],
    [
      1,
      async () => {
        const deuda = await alguno(DEUDA);
        if (!deuda) return;
        const cuerpo = { id_partida: deuda.id, importe: bs(entero(1, deuda.libre)), motivo, es_otra: true };
        anotar('rebajar', await s.caja('rebajas', cuerpo));
      },
    ],
    [
      2,
      async () => {
        const rebaja = await alguno(
          `SELECT id_rebaja::text AS id, estado, version_registro AS version_fila FROM contabilidad.rebaja_deuda
            WHERE estado IN ('POR_AUTORIZAR', 'POR_REVISAR')`,
        );
        if (!rebaja) return;
        const { id, estado, version_fila } = rebaja;
        const paso = !entero(0, 3) ? 'rechazar' : estado === 'POR_AUTORIZAR' ? 'aprobar' : 'revisar';
        const quien = estado === 'POR_AUTORIZAR' ? s.direccion : s.contador;
        const cuerpo = paso === 'rechazar' ? { motivo } : { version_fila };
        anotar(`${paso} rebaja`, await s.conta(`rebajas/${id}/${paso}`, cuerpo, quien));
      },
    ],
    [
      1,
      async () => {
        const rebaja = await alguno(
          `SELECT id_rebaja::text AS id FROM contabilidad.rebaja_deuda WHERE estado = 'REVISADA'`,
        );
        if (rebaja) anotar('anular rebaja', await s.conta(`rebajas/${rebaja.id}/anular`, { motivo }));
      },
    ],
    [
      1,
      async () => {
        const deuda = await alguno(DEUDA);
        if (!deuda) return;
        const partidas = [{ id_partida: deuda.id, importe: bs(entero(1, deuda.libre)) }];
        const cuerpo = { id_estudiante: deuda.alumno, partidas, motivo };
        const propuesto = anotar('proponer', await s.conta('castigos', cuerpo));
        if (propuesto) anotar('castigar', await s.conta(`castigos/${propuesto.id}/aprobar`, {}, s.direccion));
      },
    ],
    [
      1,
      async () => {
        const castigo = await alguno(
          `SELECT id_transaccion::text AS id FROM contabilidad.castigo_deuda WHERE estado = 'APROBADO'`,
        );
        // Lo propuso el otro contador.
        if (castigo)
          anotar('anular castigo', await s.contaConCaja(`transaccion/${castigo.id}/revert`, { motivo }, s.contador2));
      },
    ],
    [
      1,
      async () => {
        const alumno = uno(alumnos);
        const { pendientes, saldo_a_favor } = await s.leer(`deudas/${alumno}`);
        const debe = pendientes.reduce((t: number, { saldo }: Fila) => t + Math.max(cts(saldo), 0), 0);
        if (!debe) return;
        const usa = Math.min(cts(saldo_a_favor.disponible), debe);
        const cuerpo = { efectivo: bs(debe - usa), saldo_a_favor: bs(usa), es_otra: true };
        anotar('cobrar antes', await s.conta(`deudas/${alumno}/cobros`, cuerpo));
      },
    ],
    [
      1,
      async () => {
        const alumno = uno(alumnos);
        const libre = cts((await s.leer(`deudas/${alumno}`)).saldo_a_favor.disponible);
        if (libre <= 0) return;
        const cuerpo = { importe: bs(entero(1, libre)), motivo, es_otra: true };
        anotar('devolver saldo', await s.contaConCaja(`deudas/${alumno}/devoluciones`, cuerpo));
      },
    ],
    [
      2,
      async () => {
        dia += DIA;
        if (esDomingo(dia)) dia += DIA;
        await ahora();
      },
    ],
    [
      1,
      async () => {
        const debe = entero(0, 1) ? 0 : entero(1, 4500);
        const pago = { efectivo: bs(4500 - debe), ...(debe && { debe: bs(debe) }) };
        const paquete = { minutos: 120, precio: '45.00', ...pago, es_otra: true };
        const cuerpo = { id_estudiante: uno(alumnos), ...paquete };
        const vendido = anotar('paquete aparte', await s.conta('paquetes', cuerpo, s.contador2));
        if (vendido) anotar('confirmar paquete', await s.confirmarPaquete(vendido));
      },
    ],
  ];

  /** Las clases devueltas vuelven a esperar con sus horas y su saldo: se observan y se corrigen a «debe». */
  const soltarClases = async () => {
    for (const { id } of await s.e.sql(`${DECLARACION} WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADA')`)) {
      const vista = await s.leer(`declaraciones/${id}`);
      if (vista.estado === 'POR_CONFIRMAR') {
        await s.contaOk(`declaraciones/${id}/observar`, { motivo, version_fila: vista.version_fila });
      }
      const [cita] = await s.e.sql(
        `SELECT c.id_cita::text AS id, c.id_tutor::text AS tutor, c.version_registro AS version FROM servicios_educativos.cita c
           JOIN contabilidad.declaracion_cobro d USING (id_cita) WHERE d.id_declaracion = $1`,
        [id],
      );
      const lineas = vista.alumnos.map((a: Fila) => ({ id: a.id, falta: a.falta, debe: a.total_acordado }));
      const cuerpo = { version: cita.version, alumnos: lineas };
      const corregida = await s.e.llamar('post', `tutor/citas/${cita.id}/corregir`, cuerpo, ensena(cita.tutor));
      expect([corregida.status, corregida.body.error]).toEqual([200, undefined]);
    }
  };
  const DESHACER: Array<[consulta: string, ruta: (id: string) => string]> = [
    [`${DECLARACION} WHERE estado = 'CONFIRMADA'`, (id) => `declaraciones/${id}/devolver`],
    [vigente('recibo_cobro', 'id_recibo'), (id) => `recibos/${id}/anular`],
    [vigente('devolucion_saldo', 'id_devolucion'), (id) => `devoluciones/${id}/anular`],
    [`${COBRO} WHERE estado <> 'ANULADO'`, (id) => `cobros/${id}/anular`],
    [
      `SELECT id_rebaja::text AS id FROM contabilidad.rebaja_deuda WHERE estado IN ('POR_AUTORIZAR', 'POR_REVISAR', 'REVISADA')`,
      (id) => `rebajas/${id}/anular`,
    ],
    [
      `SELECT id_transaccion::text AS id FROM contabilidad.castigo_deuda WHERE estado = 'APROBADO'`,
      (id) => `transaccion/${id}/revert`,
    ],
    [
      `SELECT id_transaccion::text AS id FROM contabilidad.horas_a_favor WHERE estado = 'APROBADO'`,
      (id) => `transaccion/${id}/revert`,
    ],
    [
      `SELECT id_paquete_alumno::text AS id FROM contabilidad.paquete_alumno WHERE estado <> 'ANULADO' AND id_cobro IS NULL`,
      (id) => `paquetes/${id}/anular`,
    ],
  ];

  try {
    const bolsa = operaciones.flatMap(([veces, operacion]) => Array.from({ length: veces }, () => operacion));
    for (let paso = 0; paso < PASOS; paso += 1) {
      await uno(bolsa)();
      await revisarTodo(`paso ${paso}`);
    }
    let quedan: Array<[string, unknown]> = [['nada', null]];
    for (let vuelta = 0; vuelta < 12 && quedan.length; vuelta += 1) {
      quedan = [];
      for (const [consulta, ruta] of DESHACER) {
        for (const { id } of await s.e.sql(consulta)) {
          // Lo de un contador lo deshace el otro.
          let respuesta = await s.contaConCaja(ruta(id), { motivo });
          if (respuesta.body.error?.code === 'SEPARACION_DE_FUNCIONES') {
            respuesta = await s.contaConCaja(ruta(id), { motivo }, s.contador2);
          }
          if (!anotar(`deshacer ${ruta('').split('/')[0]}`, respuesta)) quedan.push([ruta(id), respuesta.body.error]);
        }
      }
      await revisarTodo(`deshaciendo, vuelta ${vuelta}`);
      await soltarClases();
    }
    expect(quedan).toEqual([]);
    await revisarTodo('deshecho todo');
    const quienes = [s.contador, s.contador2, s.direccion].join();
    const enCero: Record<string, string> = {
      'cada cuenta': `SELECT m.id_cuenta, SUM(m.debe - m.haber) FROM contabilidad.transaccion_movimiento_cuenta m
        JOIN contabilidad.transaccion t USING (id_transaccion) WHERE t.id_usuario_creador IN (${quienes}) GROUP BY 1 HAVING SUM(m.debe - m.haber) <> 0`,
      'cada QR': `SELECT * FROM contabilidad.pago_qr_parte`,
      'cada paquete': `SELECT numero FROM contabilidad.paquete_alumno WHERE estado <> 'ANULADO'`,
      'cada producto': `SELECT id_bien, cantidad_disponible, valor_total FROM inventario.v_stock_bien
        WHERE id_bien IN (${bienes.join()}) AND (cantidad_disponible <> 40 OR valor_total <> 200)`,
      // De una caja a otra puede pasar dinero: quien entrega lo devuelto dice de cuál sale.
      'entre todas las cajas': `SELECT SUM(efectivo) AS efectivo, SUM(qr) AS qr FROM contabilidad.v_movimiento_caja HAVING SUM(efectivo) <> 0 OR SUM(qr) <> 0`,
      'cada deuda y cada saldo': `SELECT * FROM contabilidad.partida_abierta WHERE saldo <> 0 AND id_estudiante IN (${s.alumnos.join()})`,
    };
    for (const [que, consulta] of Object.entries(enCero)) expect([que, await s.e.sql(consulta)]).toEqual([que, []]);
    if (process.env.VER_AZAR) console.log(semilla, total);
  } finally {
    await s.e.cerrar();
  }
});
