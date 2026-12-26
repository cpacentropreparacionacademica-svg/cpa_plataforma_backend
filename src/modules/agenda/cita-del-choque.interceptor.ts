import { CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { catchError, from, Observable, switchMap, throwError } from 'rxjs';
import { DataSource } from 'typeorm';
import { detalleDeError, ErrorNegocio } from '../../common/errors/error-negocio';
import { toHttpDatabaseException } from '../../common/utils/database-error.util';
import type { AuthUser } from '../../common/types/auth-user.type';
import { SesionAgendaService } from './servicios/sesion-agenda.service';

/**
 * El parte, las clases por hora y la importación rechazan una clase que ya está en el calendario.
 * Aquí se agrega `error.id_cita` para abrirla, solo si quien pregunta puede verla.
 */
@Injectable()
export class CitaDelChoqueInterceptor implements NestInterceptor {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sesiones: SesionAgendaService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((original: unknown) => {
        const error = toHttpDatabaseException(original);
        const idCita = error && citaDe(error);
        if (!idCita) return throwError(() => original);
        const { user } = context.switchToHttp().getRequest<Request>();
        return from(this.laVe(user, idCita)).pipe(
          switchMap((laVe) => throwError(() => (laVe ? conCita(error, idCita) : error))),
        );
      }),
    );
  }

  private async laVe(usuario: AuthUser | undefined, idCita: string): Promise<boolean> {
    if (!usuario) return false;
    const sesion = await this.sesiones.deAgenda(usuario);
    if (sesion.puede('SERVICIOS_EDUCATIVOS.CITA.READ')) return true;
    if (!sesion.idTutor || !sesion.puede('TUTORIA.CITAS.VER')) return false;
    const suyas = (await this.dataSource.query(
      `SELECT 1 FROM servicios_educativos.cita WHERE id_cita = $1 AND id_tutor = $2`,
      [idCita, sesion.idTutor],
    )) as unknown[];
    return suyas.length > 0;
  }
}

/** La base deja el id en el detalle de su error, que nunca sale en la respuesta. */
function citaDe(error: HttpException): string | null {
  if (detalleDeError(error, error.getStatus()).code !== 'CLASE_DE_LA_AGENDA') return null;
  const { detail } = (error.cause ?? {}) as { detail?: unknown };
  return /^id_cita=(\d+)$/.exec(String(detail))?.[1] ?? null;
}

const conCita = (error: HttpException, id_cita: string) =>
  new ErrorNegocio(error.getStatus(), error.message, {
    ...detalleDeError(error, error.getStatus()),
    datos: { id_cita },
  });
