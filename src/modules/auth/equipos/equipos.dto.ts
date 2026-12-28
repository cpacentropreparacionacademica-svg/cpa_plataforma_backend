import { IsObject, IsString, Matches, MaxLength } from 'class-validator';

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

/** Lo que contestó el navegador. Por dentro lo revisa la librería que comprueba la firma. */
export class ActivarLlaveDto extends RegistrarEquipoDto {
  @IsObject()
  respuesta!: Record<string, unknown>;
}

export class IngresoLlaveDto {
  @IsObject()
  respuesta!: Record<string, unknown>;
}

export class RenovarLlaveDto {
  /** El identificador de la llave de este navegador. No es secreto. */
  @IsString()
  @MaxLength(1400)
  credencial!: string;
}
