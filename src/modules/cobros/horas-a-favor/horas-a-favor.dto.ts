import { IsInt, IsOptional } from 'class-validator';
import { EsId, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

export class PedirHorasAFavorDto {
  @EsId('Elige el paquete.')
  id_paquete!: string;

  @EsMotivo('Escribe por qué ya no usará esas horas (de 3 a 200 letras).')
  motivo!: string;
}

export class ResolverHorasAFavorDto {
  @IsInt({ message: 'Falta la versión del documento que estabas viendo.' })
  version_fila!: number;

  @IsOptional()
  @EsMotivo('La nota debe tener de 3 a 200 letras.')
  motivo?: string | null;
}
