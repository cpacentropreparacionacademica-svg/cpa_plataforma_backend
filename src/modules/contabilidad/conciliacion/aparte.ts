import { HttpException, HttpStatus } from '@nestjs/common';
import { isMainThread, parentPort, Worker, workerData } from 'worker_threads';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { ExtractoLeido, leerExtracto, PedidoDeLectura } from './extracto/leer';
import { conciliar } from './motor/motor';
import { Entrada, Resultado } from './motor/tipos';

/**
 * Leer un archivo grande y emparejar miles de movimientos ocupa el procesador varios segundos. Eso va en
 * otro hilo, con tope de memoria y de tiempo, para que la API siga atendiendo a los demás. Lo chico, que
 * es lo de todos los meses, se hace aquí mismo: abrir un hilo tardaría más.
 */
const TRABAJOS = { leer: leerExtracto, conciliar };
type Nombre = keyof typeof TRABAJOS;
type Respuesta = { valor: unknown } | { estado: number; cuerpo: string | object } | { falla: string };

const A_LA_VEZ = 2;
const SEGUNDOS = 60;
const MEMORIA_MB = 768;
const TEXTO_CHICO = 100_000;
const MOVIMIENTOS_CHICO = 1500;

/** Un Excel va siempre aparte: comprimido no dice cuánto trabajo trae. */
export const leerAparte = (pedido: PedidoDeLectura): Promise<ExtractoLeido> => {
  const inicio = Buffer.from(pedido.contenido.subarray(0, 2)).toString('latin1');
  const chico = pedido.contenido.length < TEXTO_CHICO && inicio !== 'PK' && inicio !== '\u00d0\u00cf';
  return chico ? enseguida(() => leerExtracto(pedido)) : aparte('leer', pedido);
};
export const conciliarAparte = (entrada: Entrada): Promise<Resultado> =>
  entrada.banco.length + entrada.libro.length < MOVIMIENTOS_CHICO
    ? enseguida(() => conciliar(entrada))
    : aparte('conciliar', entrada);

const enseguida = async <T>(trabajo: () => T): Promise<T> => trabajo();

let ocupados = 0;
const esperan: Array<() => void> = [];

async function aparte<T>(nombre: Nombre, datos: unknown): Promise<T> {
  if (ocupados >= A_LA_VEZ) await new Promise<void>((seguir) => esperan.push(seguir));
  else ocupados += 1;
  try {
    return await enHilo<T>(nombre, datos);
  } finally {
    // El turno pasa directo al que espera, sin soltarlo.
    const siguiente = esperan.shift();
    if (siguiente) siguiente();
    else ocupados -= 1;
  }
}

const muyPesado = () =>
  new ErrorNegocio(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'Es demasiado para procesarlo de una vez. Usa un periodo más corto.',
    {
      code: 'ARCHIVO_MUY_GRANDE',
      field: 'archivo',
    },
  );

function enHilo<T>(nombre: Nombre, datos: unknown): Promise<T> {
  return new Promise<T>((resolver, rechazar) => {
    const hilo = new Worker(__filename, {
      workerData: { nombre, datos },
      resourceLimits: { maxOldGenerationSizeMb: MEMORIA_MB },
      // En desarrollo y en las pruebas este archivo todavía es TypeScript.
      ...(__filename.endsWith('.ts') ? { execArgv: ['-r', 'ts-node/register/transpile-only'] } : {}),
    });
    const reloj = setTimeout(() => {
      rechazar(muyPesado());
      void hilo.terminate();
    }, SEGUNDOS * 1000);
    hilo.once('message', (respuesta: Respuesta) => {
      if ('valor' in respuesta) resolver(respuesta.valor as T);
      else if ('estado' in respuesta) rechazar(new HttpException(respuesta.cuerpo, respuesta.estado));
      else rechazar(new Error(respuesta.falla));
    });
    hilo.once('error', (error: NodeJS.ErrnoException) =>
      rechazar(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? muyPesado() : error),
    );
    hilo.once('exit', () => {
      clearTimeout(reloj);
      rechazar(new Error('El cálculo terminó sin respuesta.'));
    });
  });
}

function atender({ nombre, datos }: { nombre: Nombre; datos: never }): Respuesta {
  try {
    return { valor: TRABAJOS[nombre](datos) };
  } catch (error) {
    if (error instanceof HttpException) return { estado: error.getStatus(), cuerpo: error.getResponse() };
    return { falla: error instanceof Error ? (error.stack ?? error.message) : String(error) };
  }
}

if (!isMainThread && (workerData as { nombre?: string } | null)?.nombre) {
  parentPort?.postMessage(atender(workerData as { nombre: Nombre; datos: never }));
}
