import { exigirFecha, hoyLaPaz } from '../../../../common/utils/fecha-negocio.util';
import { Fila, invalido, noCumple } from '../../gestion/gestion.comun';
import { Lectura } from './lectura';
import { Comparado } from './repetidos';

/** Nada con error o en duda se guarda o se descarta sin que alguien lo diga. */
export function decidir(lectura: Lectura, filas: Comparado[], datos: Fila) {
  const decisiones = (datos.decisiones && typeof datos.decisiones === 'object' ? datos.decisiones : {}) as Fila;
  const pendientes = [
    ...lectura.errores.filter(({ fila }) => decisiones[fila] !== 'OMITIR'),
    ...filas.filter(
      ({ fila, estado }) => estado === 'DUDOSO' && !['GUARDAR', 'OMITIR'].includes(String(decisiones[fila])),
    ),
  ].map(({ fila }) => fila);
  if (pendientes.length) {
    const lista = pendientes.slice(0, 10).join(', ') + (pendientes.length > 10 ? '…' : '');
    throw noCumple(
      'decisiones',
      `Falta decidir qué hacer con ${pendientes.length} filas: ${lista}.`,
      'FILAS_SIN_DECIDIR',
    );
  }
  if (lectura.saltos.length && datos.aceptar_saltos !== true) {
    throw noCumple(
      'aceptar_saltos',
      `El saldo no sigue al anterior en la fila ${lectura.saltos[0].fila}: puede faltar un movimiento. Descarga otra vez el extracto o acéptalo así.`,
      'SALDO_CON_SALTOS',
    );
  }
  const guardar = filas.filter(({ fila, estado }) =>
    estado === 'NUEVO' ? decisiones[fila] !== 'OMITIR' : decisiones[fila] === 'GUARDAR',
  );
  const repetidas = filas.filter(({ fila, estado }) => estado === 'REPETIDO' && decisiones[fila] !== 'GUARDAR').length;
  if (!guardar.length && !filas.length)
    throw noCumple('archivo', 'El archivo no tiene ningún movimiento.', 'SIN_MOVIMIENTOS');
  return { guardar, repetidas, descartadas: lectura.errores.length + filas.length - guardar.length - repetidas };
}

export function leerRango(lectura: Lectura, datos: Fila) {
  const { movimientos } = lectura;
  const desde = datos.desde ? exigirFecha(datos.desde, 'desde') : (lectura.desde as string);
  const hasta = datos.hasta ? exigirFecha(datos.hasta, 'hasta') : (lectura.hasta as string);
  if (desde > movimientos[0].fecha || hasta < movimientos[movimientos.length - 1].fecha) {
    throw invalido('hasta', 'Las fechas del extracto tienen que incluir todos sus movimientos.');
  }
  if (hasta > hoyLaPaz()) throw invalido('hasta', 'El extracto no puede llegar más allá de hoy.');
  return { desde, hasta };
}
