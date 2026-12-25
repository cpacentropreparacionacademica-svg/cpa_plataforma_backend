/** Etiquetas que no salen bien de convertir el valor a texto (acentos y siglas). */
const ETIQUETAS: Record<string, string> = {
  ACTIVO_FIJO: 'Activo fijo',
  ALEMAN: 'Alemán (amortización constante)',
  AMERICANO: 'Americano (capital al final)',
  FRANCES: 'Francés (cuota fija)',
  COMISION: 'Comisión',
  FULL_TIME: 'Tiempo completo',
  PART_TIME: 'Medio tiempo',
  LINEA_RECTA: 'Línea recta',
  SDD: 'Suma de dígitos decreciente',
  UNIDADES: 'Unidades producidas',
  MERCADERIA: 'Mercadería',
  NO_CORRIENTE: 'No corriente',
  PEPS: 'PEPS (primero en entrar, primero en salir)',
  UEPS: 'UEPS (último en entrar, primero en salir)',
  PROM: 'Costo promedio',
  TRIMESTRAL: 'Trimestral',
  AUTOEVALUACION: 'Autoevaluación',
  LIQUIDACION: 'Liquidación',
};

/** `PLAZO_FIJO` → `Plazo fijo`. Un valor ya escrito en mayúsculas y minúsculas se respeta. */
export function etiquetaOpcion(valor: string): string {
  if (ETIQUETAS[valor]) return ETIQUETAS[valor];
  const texto = valor.replace(/_/g, ' ').trim();
  if (texto !== texto.toUpperCase()) return texto.charAt(0).toUpperCase() + texto.slice(1);
  return texto.charAt(0) + texto.slice(1).toLowerCase();
}
