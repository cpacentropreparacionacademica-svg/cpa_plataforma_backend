import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, ValidateNested } from 'class-validator';
import { EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

export class PartidaCastigadaDto {
  @EsId('Una de las deudas no es válida.')
  id_partida!: string;

  @EsImporte('El importe debe tener hasta dos decimales.')
  importe!: string;
}

export class ProponerCastigoDto {
  @EsId('Elige al alumno.')
  id_estudiante!: string;

  @IsArray({ message: 'Elige qué deudas se dan por perdidas.' })
  @ArrayMinSize(1, { message: 'Elige qué deudas se dan por perdidas.' })
  @ArrayMaxSize(100, { message: 'Son demasiadas deudas para un solo castigo.' })
  @ValidateNested({ each: true })
  @Type(() => PartidaCastigadaDto)
  partidas!: PartidaCastigadaDto[];

  @EsMotivo('Escribe por qué se da por perdida (de 3 a 200 letras).')
  motivo!: string;
}

export class AprobarCastigoDto {
  @IsOptional()
  @EsMotivo('La nota debe tener de 3 a 200 letras.')
  motivo?: string | null;
}

export class RechazarCastigoDto {
  @IsOptional()
  @EsMotivo('La nota debe tener de 3 a 200 letras.')
  motivo?: string | null;
}
