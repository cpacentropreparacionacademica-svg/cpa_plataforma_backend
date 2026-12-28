import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { EsFecha, EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';
import { CajaElegidaDto } from '../paquetes/salida-de-caja';

export class AplicarDto {
  @EsId('Uno de los saldos no es válido.')
  id_partida!: string;

  @EsImporte('El importe debe tener hasta dos decimales.')
  importe!: string;
}

/** Efectivo que se entrega al alumno de lo que tenía a favor. */
export class DevolverSaldoDto {
  @EsImporte('El importe debe tener hasta dos decimales.')
  importe!: string;

  @EsMotivo('Escribe por qué se le devuelve (de 3 a 200 letras).')
  motivo!: string;

  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;

  /** Ya hay uno igual registrado hace un momento y se confirma que este es otro. */
  @IsOptional()
  @IsBoolean({ message: 'Confirma si es otro o deja de enviarlo.' })
  es_otra?: boolean;

  /** De qué caja sale el efectivo. Es esto o `fuera_de_caja`. */
  @IsOptional()
  @ValidateNested()
  @Type(() => CajaElegidaDto)
  caja?: CajaElegidaDto | null;

  @IsOptional()
  @EsMotivo('Escribe por qué no salió de una caja (de 3 a 200 letras).')
  fuera_de_caja?: string | null;
}

/** Sin `aplicar`, el cobro cancela lo más antiguo. */
export class CobrarDto {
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

  /** De cuánto fue el pago por QR entero, si se reparte con una clase, un paquete u otro recibo. */
  @IsOptional()
  @EsImporte('El total del pago por QR debe ser un importe con hasta dos decimales.')
  qr_total?: string | null;

  /** Cuánto se paga con lo que el alumno ya tenía a favor. Solo si alguien lo elige. */
  @IsOptional()
  @EsImporte('El saldo a favor debe ser un importe con hasta dos decimales.')
  saldo_a_favor?: string;

  /** Lo que pagó por encima y se confirma dejar a su favor: tiene que ser exactamente la diferencia. */
  @IsOptional()
  @EsImporte('Lo que queda a favor debe ser un importe con hasta dos decimales.')
  queda_a_favor?: string;

  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;

  @IsOptional()
  @IsString({ message: 'La observación debe ser un texto.' })
  @MaxLength(200, { message: 'La observación es demasiado larga.' })
  observacion?: string | null;

  @IsOptional()
  @IsArray({ message: 'Indica qué saldos paga.' })
  @ArrayMinSize(1, { message: 'Indica qué saldos paga.' })
  @ArrayMaxSize(100, { message: 'Son demasiados saldos para un solo cobro.' })
  @ValidateNested({ each: true })
  @Type(() => AplicarDto)
  aplicar?: AplicarDto[];

  /** Ya hay uno igual registrado hace un momento y se confirma que este es otro. */
  @IsOptional()
  @IsBoolean({ message: 'Confirma si es otro o deja de enviarlo.' })
  es_otra?: boolean;
}
