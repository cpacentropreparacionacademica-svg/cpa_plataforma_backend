import { IsBoolean, IsInt, IsOptional } from 'class-validator';
import { EsFecha, EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

const VERSION = 'Falta la versión de la rebaja que estabas viendo.';

export class RebajarDto {
  @EsId('Elige qué deuda se rebaja.')
  id_partida!: string;

  @EsImporte('La rebaja debe ser un importe con hasta dos decimales.')
  importe!: string;

  @EsMotivo('Escribe por qué se le rebaja (de 3 a 200 letras).')
  motivo!: string;

  /** Ya hay una igual registrada hace un momento y se confirma que esta es otra. */
  @IsOptional()
  @IsBoolean({ message: 'Indica sí o no.' })
  es_otra?: boolean;
}

export class ResolverRebajaDto {
  @IsInt({ message: VERSION })
  version_fila!: number;
}

export class RevisarRebajaDto extends ResolverRebajaDto {
  @IsOptional()
  @EsFecha('La fecha contable no es válida.')
  fecha_contable?: string | null;
}

export class RechazarRebajaDto {
  @IsOptional()
  @IsInt({ message: VERSION })
  version_fila?: number;

  @EsMotivo('Escribe el motivo (de 3 a 200 letras).')
  motivo!: string;
}
