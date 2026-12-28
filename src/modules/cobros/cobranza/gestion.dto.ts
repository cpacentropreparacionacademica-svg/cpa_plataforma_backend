import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { EsFecha, EsImporte } from '../../agenda/dto/cuerpo.pipe';

export const MEDIOS = ['LLAMADA', 'WHATSAPP', 'EN_PERSONA', 'OTRO'] as const;
export const RESULTADOS = ['PROMETIO', 'NO_CONTESTA', 'NO_PUEDE', 'RECLAMA', 'OTRO'] as const;

/** Lo que se habló con un alumno que debe. */
export class GestionDto {
  /** Hoy, si no se indica. */
  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;

  @IsIn(MEDIOS, { message: 'Di cómo hablaste: llamada, WhatsApp, en persona u otro.' })
  medio!: (typeof MEDIOS)[number];

  @IsIn(RESULTADOS, { message: 'Di qué respondió.' })
  resultado!: (typeof RESULTADOS)[number];

  @IsOptional()
  @EsFecha('La fecha en que prometió pagar no es válida.')
  promesa_fecha?: string | null;

  /** Si no dijo cuánto, todo lo que debe. */
  @IsOptional()
  @EsImporte('Lo que prometió debe ser un importe con hasta dos decimales.')
  promesa_importe?: string | null;

  @IsOptional()
  @EsFecha('El día para volver a llamar no es válido.')
  volver_el?: string | null;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'La nota debe ser un texto.' })
  @MaxLength(300, { message: 'La nota es demasiado larga.' })
  nota?: string | null;
}
