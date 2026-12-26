import { EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

export class CorregirTotalQrDto {
  @EsImporte('El total del pago debe ser un importe con hasta dos decimales.')
  total!: string;

  @EsMotivo('Escribe por qué cambia el total (de 3 a 200 letras).')
  motivo!: string;
}
