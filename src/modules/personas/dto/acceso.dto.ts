import { ArrayMaxSize, ArrayUnique, IsArray, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

const IDENTIFICADOR = /^[1-9]\d{0,17}$/;
export const NOMBRE_USUARIO = {
  formato: /^[A-Za-z0-9._-]{3,80}$/,
  mensaje: 'El nombre de usuario lleva de 3 a 80 letras sin tilde, números, puntos o guiones.',
};
const comoTexto = ({ value }: { value: unknown }) => (typeof value === 'number' ? String(value) : value);

export class CrearAccesoDto {
  @IsOptional()
  @Transform(comoTexto)
  @Matches(IDENTIFICADOR, { message: 'El tutor elegido no es válido.' })
  id_tutor?: string;

  @IsOptional()
  @Transform(comoTexto)
  @Matches(IDENTIFICADOR, { message: 'El empleado elegido no es válido.' })
  id_empleado?: string;

  @IsOptional()
  @Transform(comoTexto)
  @Matches(IDENTIFICADOR, { message: 'La persona elegida no es válida.' })
  id_persona?: string;

  @IsString()
  @Matches(NOMBRE_USUARIO.formato, { message: NOMBRE_USUARIO.mensaje })
  nombre_usuario!: string;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  roles?: string[];
}

export class CambiarRolesDto {
  /** Códigos de rol con los que queda la persona. Vacío: sin roles. */
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  roles!: string[];
}
