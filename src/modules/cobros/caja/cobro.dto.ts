import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { EsFecha, EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

export const TIPOS_RENGLON = [
  'DEUDA',
  'POR_CONFIRMAR',
  'CLASE',
  'ANTICIPO',
  'PAQUETE',
  'PRODUCTO',
  'CASTIGADA',
  'CARGO',
] as const;
export type TipoRenglon = (typeof TIPOS_RENGLON)[number];
/** `OTRO`: algo que no está en el catálogo. `ANTERIOR`: una deuda de antes del sistema, que no es un ingreso. */
export const CLASES_CARGO = ['OTRO', 'ANTERIOR'] as const;
export type ClaseCargo = (typeof CLASES_CARGO)[number];

const IMPORTE = 'El importe debe tener hasta dos decimales.';
const VERSION = 'Falta la versión del cobro que estabas viendo.';

export class RebajaDeRenglonDto {
  @EsImporte('La rebaja debe ser un importe con hasta dos decimales.')
  importe!: string;

  @EsMotivo('Escribe por qué se le rebaja (de 3 a 200 letras).')
  motivo!: string;
}

/** Qué campos lleva cada tipo lo comprueba `cobro-renglones.service.ts`, que dice cuál falta. */
export class RenglonDto {
  @IsIn(TIPOS_RENGLON, { message: 'Ese tipo de renglón no existe.' })
  tipo!: TipoRenglon;

  @IsOptional()
  @EsImporte(IMPORTE)
  importe?: string;

  @IsOptional()
  @EsId('Esa deuda no es válida.')
  id_partida?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => RebajaDeRenglonDto)
  rebaja?: RebajaDeRenglonDto | null;

  @IsOptional()
  @EsId('Esa clase no es válida.')
  id_cita?: string;

  /** De lo que quedó debiendo y contabilidad todavía no confirmó. */
  @IsOptional()
  @EsId('Eso que se paga no es válido.')
  id_declaracion?: string;

  @IsOptional()
  @EsId('Ese paquete no es válido.')
  id_paquete?: string;

  @IsOptional()
  @EsId('Ese producto no es válido.')
  id_bien?: string;

  @IsOptional()
  @Type(() => String)
  @Matches(/^\d{1,6}(\.\d{1,3})?$/, { message: 'La cantidad debe ser un número con hasta tres decimales.' })
  cantidad?: string;

  @IsOptional()
  @EsImporte('El precio debe tener hasta dos decimales.')
  precio?: string | null;

  @IsOptional()
  @EsId('Esa deuda castigada no es válida.')
  id_castigo?: string;

  @IsOptional()
  @IsIn(CLASES_CARGO, { message: 'Di si es otro cobro o una deuda anterior.' })
  clase?: ClaseCargo;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Matches(/^[^\r\n]{3,120}$/, { message: 'Escribe qué se le cobra (de 3 a 120 letras).' })
  concepto?: string;

  /** Desde cuándo lo debe. Si falta, desde el día del cobro. */
  @IsOptional()
  @EsFecha('La fecha de la deuda no es válida.')
  fecha_origen?: string | null;
}

export class CobroCajaDto {
  @IsOptional()
  @EsId('Elige al alumno.')
  id_estudiante?: string | null;

  @IsOptional()
  @EsId('Elige en qué tienda estás.')
  id_tienda?: string | null;

  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;

  @IsArray({ message: 'Elige qué se está pagando.' })
  @ArrayMinSize(1, { message: 'Elige qué se está pagando.' })
  @ArrayMaxSize(50, { message: 'Son demasiados renglones para un solo cobro.' })
  @ValidateNested({ each: true })
  @Type(() => RenglonDto)
  renglones!: RenglonDto[];

  /** Lo que entregó en billetes. Lo que sobra es vuelto. */
  @IsOptional()
  @EsImporte('El efectivo debe ser un importe con hasta dos decimales.')
  efectivo?: string;

  @IsOptional()
  @EsImporte('El QR debe ser un importe con hasta dos decimales.')
  qr?: string;

  @IsOptional()
  @IsString({ message: 'La referencia del QR debe ser un texto.' })
  @MaxLength(80, { message: 'La referencia del QR es demasiado larga.' })
  referencia_qr?: string | null;

  /** De cuánto fue el pago por QR entero, si se reparte con otros documentos. */
  @IsOptional()
  @EsImporte('El total del pago por QR debe ser un importe con hasta dos decimales.')
  qr_total?: string | null;

  @IsOptional()
  @EsImporte('El saldo a favor debe ser un importe con hasta dos decimales.')
  saldo_a_favor?: string;

  /** Qué parte de los paquetes, los productos y los cargos queda debiendo. Puede ser todo. */
  @IsOptional()
  @EsImporte('Lo que queda debiendo debe ser un importe con hasta dos decimales.')
  debe?: string;

  @IsOptional()
  @EsImporte('Lo que queda a favor debe ser un importe con hasta dos decimales.')
  queda_a_favor?: string;

  /** Lo que la pantalla decía que se iba a cobrar. Si un precio cambió mientras tanto, no se registra. */
  @IsOptional()
  @EsImporte('El total que viste debe ser un importe con hasta dos decimales.')
  total_visto?: string | null;

  @IsOptional()
  @IsString({ message: 'La observación debe ser un texto.' })
  @MaxLength(200, { message: 'La observación es demasiado larga.' })
  observacion?: string | null;

  /** Ya hay uno igual registrado hace un momento y se confirma que este es otro. */
  @IsOptional()
  @IsBoolean({ message: 'Confirma si es otro o deja de enviarlo.' })
  es_otra?: boolean;
}

/** El cobro entero como debe quedar. El alumno, la tienda y la fecha no cambian. */
export class CorregirCobroDto extends CobroCajaDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @IsOptional()
  @EsMotivo('Escribe qué se corrigió (de 3 a 200 letras).')
  motivo?: string | null;
}

export class AnularCobroPropioDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @EsMotivo('Escribe el motivo (de 3 a 200 letras).')
  motivo!: string;

  /** Lo pagado por QR queda a favor del alumno. */
  @IsOptional()
  @IsBoolean({ message: 'Di si lo pagado por QR queda a favor del alumno.' })
  qr_a_favor?: boolean | null;
}

export class ObservarCobroDto {
  @IsOptional()
  @IsInt({ message: VERSION })
  version_fila?: number;

  @EsMotivo('Escribe qué hay que revisar (de 3 a 200 letras).')
  motivo!: string;
}

export class RevisarCobroDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @IsOptional()
  @EsImporte('El efectivo recibido debe ser un importe con hasta dos decimales.')
  efectivo_recibido?: string | null;

  @IsOptional()
  @EsMotivo('Escribe por qué el efectivo no coincide (de 3 a 200 letras).')
  motivo_diferencia?: string | null;

  @IsOptional()
  @EsFecha('La fecha contable no es válida.')
  fecha_contable?: string | null;
}
