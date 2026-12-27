import { spawnSync } from 'child_process';
import path from 'path';
import { crearEntorno, Fila } from '../etapa1/entorno';
import { descuadres } from '../etapa1/cuadre';
import { DATOS } from '../etapa4/datos-anteriores';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { abrirVentanilla, HORAS } from './ventanilla';

jest.setTimeout(300000);

const TABLAS = {
  cobros: 'contabilidad.cobro_caja',
  renglones: 'contabilidad.cobro_caja_renglon',
  eventos: 'contabilidad.cobro_caja_evento',
  rebajas: 'contabilidad.rebaja_deuda',
  castigos: 'contabilidad.castigo_deuda',
  gestiones: 'contabilidad.gestion_cobranza',
  promesas: 'contabilidad.v_promesa_de_pago',
  porRevisar: 'contabilidad.v_deuda_por_revisar',
  partidas: 'contabilidad.partida_abierta',
  asientos: 'contabilidad.transaccion',
  lineas: 'contabilidad.transaccion_movimiento_cuenta',
  caja: 'contabilidad.v_movimiento_caja',
  existencias: 'inventario.v_stock_bien',
  cuentas: 'contabilidad.configuracion_cuenta_operativa',
  plan: 'contabilidad.cuenta',
  permisos: 'seguridad.rol_permiso',
  reglas: 'servicios_educativos.agenda_regla',
};
const foto = (sql: (consulta: string) => Promise<Fila[]>, tablas = Object.entries(TABLAS)) =>
  Promise.all(
    tablas.map(async ([que, t]) => [que, await sql(`SELECT to_jsonb(x) AS f FROM ${t} x ORDER BY to_jsonb(x)::text`)]),
  );

const repetir = () => {
  const { status, stdout, stderr } = spawnSync('node', ['scripts/migrate-prod.js'], {
    ...{ cwd: path.resolve(__dirname, '../..'), env: process.env, encoding: 'utf8' },
  });
  return [status, status ? `${stdout}${stderr}`.slice(-600) : ''];
};
const OLVIDAR = `DELETE FROM infraestructura.schema_migrations WHERE filename >= '106'`;

it('volver a aplicar todas sobre una base con cobros no cambia nada, ni lo que eligió el contador', async () => {
  const s = await abrirVentanilla('cobro_migracion');
  try {
    const [una, otra] = [await s.deber(s.a, HORAS[0]), await s.deber(s.a, HORAS[1])];
    const producto = await s.producto(5);
    const deuda = (id_partida: string, importe: string) => ({ tipo: 'DEUDA', id_partida, importe });
    const revisado = await s.cobrarOk({
      id_estudiante: s.a,
      renglones: [{ ...deuda(una.id_partida, '50.00'), rebaja: { importe: '5.00', motivo: 'Hermanos' } }],
      ...{ efectivo: '30.00', qr: '20.00', referencia_qr: 'QR-1', qr_total: '50.00' },
    });
    expect((await s.revisar(revisado.id)).status).toBe(200);
    const pendiente = await s.cobrarOk({
      id_estudiante: s.a,
      renglones: [deuda(una.id_partida, '10.00'), { tipo: 'PRODUCTO', id_bien: producto, cantidad: '2' }],
      efectivo: '100.00',
    });
    await s.conta('castigos', {
      ...{ id_estudiante: s.a, motivo: 'No paga', partidas: [{ id_partida: otra.id_partida, importe: '5.00' }] },
    });
    const cargo = {
      tipo: 'CARGO',
      clase: 'ANTERIOR',
      concepto: 'Diciembre',
      importe: '90.00',
      fecha_origen: '2026-12-01',
    };
    await s.cobrarOk({ id_estudiante: s.b, renglones: [cargo], debe: '90.00' }, s.contador2);
    await s.contaOk(`deudas/${s.b}/gestiones`, {
      medio: 'LLAMADA',
      resultado: 'PROMETIO',
      promesa_fecha: '2027-03-05',
    });
    // El contador eligió otra cuenta y dirección otro límite: se respetan.
    await s.e.sql(
      `UPDATE contabilidad.configuracion_cuenta_operativa SET por_confirmar = false,
              id_cuenta = (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'INGRESO_SOBRANTE_CAJA')
        WHERE codigo = 'RECUPERACION_INCOBRABLES'`,
    );
    await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET rebaja_maxima_porcentaje = 7`);
    const antes = await foto(s.e.sql);
    await s.e.sql(OLVIDAR);
    expect(repetir()).toEqual([0, '']);
    expect(await foto(s.e.sql)).toEqual(antes);
    // Y todo sigue andando sobre lo que quedó a medias.
    expect((await s.revisar(pendiente.id)).status).toBe(200);
    await s.cuadra();
  } finally {
    await s.e.cerrar();
  }
});

it('sobre una base en uso con la versión anterior, los datos que había no cambian', async () => {
  const VIEJAS = Object.entries(TABLAS).filter(([que]) =>
    ['partidas', 'asientos', 'lineas', 'existencias'].includes(que),
  );
  let antes: unknown;
  const e = await crearEntorno('cobro_migracion', {
    preparar: async (cliente) => {
      await migrarHastaAntesDe(cliente, '070');
      await cliente.query(DATOS);
      const { status, stdout, stderr } = spawnSync('node', ['scripts/migrate-prod.js'], {
        cwd: path.resolve(__dirname, '../..'),
        env: { ...process.env, PGDATABASE: cliente.database },
        encoding: 'utf8',
      });
      if (status !== 0) throw new Error(`${stdout}${stderr}`);
      await cliente.query(OLVIDAR);
      // La misma zona horaria que usa el servidor: si no, el mismo instante se escribe distinto.
      await cliente.query(`SET TIME ZONE 'America/La_Paz'`);
      antes = await foto(async (consulta) => (await cliente.query(consulta)).rows, VIEJAS);
    },
  });
  try {
    expect(await foto(e.sql, VIEJAS)).toEqual(antes);
    expect(await descuadres(e)).toEqual({});
  } finally {
    await e.cerrar();
  }
});

describe('una sola llave por pago QR', () => {
  const con = async (sembrar: string) => {
    const e = await crearEntorno('cobro_migracion', {
      preparar: async (cliente) => {
        await migrarHastaAntesDe(cliente, '121');
        await cliente.query(sembrar);
      },
    });
    try {
      return await e.sql(`SELECT referencia, documento, importe::text FROM contabilidad.pago_qr_parte ORDER BY 2`);
    } finally {
      await e.cerrar();
    }
  };
  const pagos = `INSERT INTO contabilidad.pago_qr (referencia, monto) VALUES ('0048213377', 100), ('PAÑO1', 5), ('000', 7), ('BNB77', 9);
    INSERT INTO contabilidad.pago_qr_parte (referencia, documento, importe) VALUES
      ('0048213377', 'CB-1', 60), ('0048213377', 'CB-2', 40), ('PAÑO1', 'CB-3', 5), ('000', 'CB-4', 7), ('BNB77', 'CB-5', 9);`;

  it('reescribe las guardadas sin tocar sus partes', async () => {
    expect(await con(pagos)).toEqual([
      { referencia: '48213377', documento: 'CB-1', importe: '60.00' },
      { referencia: '48213377', documento: 'CB-2', importe: '40.00' },
      { referencia: 'PAO1', documento: 'CB-3', importe: '5.00' },
      { referencia: '000', documento: 'CB-4', importe: '7.00' },
      { referencia: 'BNB77', documento: 'CB-5', importe: '9.00' },
    ]);
  });

  it('se detiene y dice dónde si dos eran el mismo pago', async () => {
    const repetido = `INSERT INTO contabilidad.pago_qr (referencia, monto) VALUES ('48213377', 30);
      INSERT INTO contabilidad.pago_qr_parte (referencia, documento, importe) VALUES ('48213377', 'CB-9', 30);`;
    await expect(con(pagos + repetido)).rejects.toThrow(/más de un número: 0048213377 y 48213377 en CB-1, CB-2, CB-9/);
  });
});
