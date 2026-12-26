import { ArchivoLeido, leerArchivo } from './celdas';
import { aplicarGuardado, Formato, reconocer } from './formato';
import { interpretar, Lectura } from './lectura';
import { explicarDudas, leerFormato, muestraDeColumnas } from './previa';

export interface PedidoDeLectura {
  contenido: Uint8Array;
  /** El que corrigió la persona en pantalla. */
  elegido?: unknown;
  /** El que confirmó la vez pasada. */
  guardado: Formato | null;
  hoy: string;
}
export interface ExtractoLeido {
  tipo: ArchivoLeido['tipo'];
  formato: Formato;
  origen: 'ELEGIDO' | 'GUARDADO' | 'RECONOCIDO';
  comprobado: boolean | null;
  dudas: ReturnType<typeof explicarDudas>;
  columnas: ReturnType<typeof muestraDeColumnas>;
  lectura: Lectura;
}

/** Del archivo a los movimientos, sin tocar la base: puede correr fuera del hilo que atiende a los demás. */
export function leerExtracto({ contenido, elegido, guardado: previo, hoy }: PedidoDeLectura): ExtractoLeido {
  const { tipo, filas } = leerArchivo(Buffer.from(contenido.buffer, contenido.byteOffset, contenido.byteLength));
  const reconocido = reconocer(filas);
  const guardado = previo && aplicarGuardado(filas, previo);
  // La vez pasada no traía saldo y ahora sí: se aprovecha para comprobar.
  if (guardado && guardado.columnas.saldo === undefined) guardado.columnas.saldo = reconocido.formato.columnas.saldo;
  const formato = elegido ? leerFormato(elegido, filas) : (guardado ?? reconocido.formato);
  const origen = elegido ? 'ELEGIDO' : guardado ? 'GUARDADO' : 'RECONOCIDO';
  return {
    tipo,
    formato,
    origen,
    comprobado: reconocido.verificado === null ? null : reconocido.verificado >= 0.9,
    dudas: origen === 'RECONOCIDO' ? explicarDudas(reconocido.dudas) : [],
    columnas: muestraDeColumnas(filas, formato),
    lectura: interpretar(filas, formato, hoy),
  };
}
