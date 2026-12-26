import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { EsFecha, EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

/** Del catálogo (`id_paquete`) o a medida (`minutos` y `precio`). Lo pagado debe sumar el precio. */
export class VenderPaqueteDto {
  @EsId('Elige al alumno.')
  id_estudiante!: string;

  @IsOptional()
  @EsId('Ese paquete no es válido.')
  id_paquete?: string | null;

  @IsOptional()
  @IsInt({ message: 'Las horas se indican en minutos enteros.' })
  @Min(1, { message: 'El paquete debe tener al menos un minuto.' })
  @Max(60000, { message: 'Son demasiadas horas para un paquete.' })
  minutos?: number | null;

  @IsOptional()
  @EsImporte('El precio debe ser un importe con hasta dos decimales.')
  precio?: string | null;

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

  @IsOptional()
  @EsImporte('Lo que queda debiendo debe ser un importe con hasta dos decimales.')
  debe?: string;

  @IsOptional()
  @EsFecha('La fecha de venta no es válida.')
  fecha?: string | null;

  /** Sin enviarla, la de su catálogo o la de las reglas. `null`: no vence. */
  @IsOptional()
  @EsFecha('La fecha de vencimiento no es válida.')
  vence?: string | null;

  @IsOptional()
  @IsString({ message: 'La observación debe ser un texto.' })
  @MaxLength(200, { message: 'La observación es demasiado larga.' })
  observacion?: string | null;
}

export class ProrrogarPaqueteDto {
  @EsFecha('Indica la nueva fecha de vencimiento.')
  vence!: string;

  @EsMotivo('Escribe por qué se prorroga (de 3 a 200 letras).')
  motivo!: string;
}

export class VencerPaquetesDto {
  @IsArray({ message: 'Elige al menos un paquete vencido.' })
  @ArrayMinSize(1, { message: 'Elige al menos un paquete vencido.' })
  @ArrayMaxSize(100, { message: 'Registra hasta 100 a la vez.' })
  @EsId('Uno de los paquetes no es válido.', { each: true })
  paquetes!: string[];

  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;
}
