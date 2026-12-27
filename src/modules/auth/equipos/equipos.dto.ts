import { IsString, Matches, MaxLength } from 'class-validator';

export class RegistrarEquipoDto {
  /** Con qué nombre lo verá la persona en «Mis equipos». */
  @IsString()
  @Matches(/\S/, { message: 'Escribe un nombre para este equipo.' })
  @MaxLength(80)
  nombre!: string;
}

export class IngresoEquipoDto {
  /** Lo que devolvió el registro del equipo o su último ingreso. */
  @IsString()
  @MaxLength(300)
  credencial!: string;
}
