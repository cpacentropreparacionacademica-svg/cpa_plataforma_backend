import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { toImporte } from '../reportes/reportes-query.util';
import { PuntoAutomatico, PUNTOS } from './control.puntos';
import { conflicto, Fila, Gestion, invalido, leerId, leerMotivo } from './gestion.comun';
import { GestionRepository, nombreDe } from './gestion.repository';

export interface Punto {
  codigo: string;
  titulo: string;
  tipo: 'AUTOMATICO' | 'MANUAL';
  nivel: 'BLOQUEA' | 'ADVIERTE';
  estado: 'OK' | 'PENDIENTE';
  cantidad: number;
  importe: string | null;
  mensaje: string | null;
  ejemplos: string[];
  marca: Fila | null;
}

export interface Control {
  puede_cerrar: boolean;
  bloquean: number;
  advierten: number;
  puntos: Punto[];
}

/** Lista de control: qué falta para poder cerrar, sin suponer nada de lo que decide el contador. */
@Injectable()
export class ControlService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly repositorio: GestionRepository,
  ) {}

  async obtener(idTexto: string) {
    const gestion = await this.repositorio.obtener(this.dataSource.manager, leerId(idTexto, 'id'));
    const control = await this.revisar(this.dataSource.manager, gestion);
    const data = {
      gestion: { id: gestion.id_gestion, codigo: String(gestion.anio), estado: gestion.estado },
      ...control,
    };
    return { success: true, message: 'Lista de control.', data };
  }

  async marcar(idTexto: string, codigo: string, body: Fila, usuario?: string) {
    const id = leerId(idTexto, 'id');
    if (typeof body?.hecho !== 'boolean') throw invalido('hecho', 'Indica si el punto está hecho.', 'DATO_OBLIGATORIO');
    const nota = body.nota == null || body.nota === '' ? null : leerMotivo(body.nota, 'nota');
    try {
      await this.dataSource.transaction(async (manager) => {
        const gestion = await this.repositorio.obtener(manager, id, true);
        if (gestion.estado === 'CERRADA') throw conflicto('GESTION_CERRADA', 'La gestión ya está cerrada.');
        const punto = (await this.manuales(manager, gestion)).find((manual) => manual.codigo === codigo);
        if (!punto) throw invalido('codigo', 'Ese punto no se confirma a mano.');
        await manager.query(
          `INSERT INTO contabilidad.gestion_control_marca (id_gestion, codigo, hecho, nota, por) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id_gestion, codigo) DO UPDATE SET hecho = EXCLUDED.hecho, nota = EXCLUDED.nota, por = EXCLUDED.por, en = now()`,
          [id, codigo, body.hecho, nota, usuario ?? null],
        );
      });
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
    return this.obtener(id);
  }

  async revisar(manager: EntityManager, gestion: Gestion): Promise<Control> {
    const puntos = [this.terminada(gestion), await this.cuentas(manager)];
    for (const punto of PUNTOS) {
      if (await this.aplica(manager, punto)) puntos.push(await this.comprobar(manager, punto, gestion));
    }
    puntos.push(...(await this.manuales(manager, gestion)));
    const pendientes = puntos.filter((punto) => punto.estado === 'PENDIENTE');
    const bloquean = pendientes.filter((punto) => punto.nivel === 'BLOQUEA').length;
    return { puede_cerrar: bloquean === 0, bloquean, advierten: pendientes.length - bloquean, puntos };
  }

  private async aplica(manager: EntityManager, punto: PuntoAutomatico): Promise<boolean> {
    if (!punto.requiere) return true;
    const [{ existe }] = (await manager.query(
      `SELECT bool_and(to_regclass(t) IS NOT NULL) AS existe FROM unnest($1::text[]) t`,
      [punto.requiere],
    )) as Array<{ existe: boolean }>;
    return existe;
  }

  private async comprobar(manager: EntityManager, punto: PuntoAutomatico, gestion: Gestion): Promise<Punto> {
    const [fila] = (await manager.query(punto.sql, [gestion.fecha_inicio, gestion.fecha_fin])) as Fila[];
    return this.automatico(punto, Number(fila?.cantidad ?? 0), fila);
  }

  private automatico(
    punto: Pick<PuntoAutomatico, 'codigo' | 'titulo' | 'nivel' | 'mensaje'>,
    cantidad: number,
    fila: Fila = {},
  ): Punto {
    const pendiente = cantidad > 0;
    return {
      codigo: punto.codigo,
      titulo: punto.titulo,
      tipo: 'AUTOMATICO',
      nivel: punto.nivel,
      estado: pendiente ? 'PENDIENTE' : 'OK',
      cantidad,
      importe: pendiente && fila.importe != null ? toImporte(fila.importe) : null,
      mensaje: pendiente ? punto.mensaje : null,
      ejemplos: pendiente ? ((fila.ejemplos as string[] | null) ?? []) : [],
      marca: null,
    };
  }

  /** «Hoy» es el de La Paz: a las 20:00 del 31 de diciembre en UTC ya es enero. */
  private terminada(gestion: Gestion): Punto {
    const [anio, mes, dia] = gestion.fecha_fin.split('-');
    return this.automatico(
      {
        codigo: 'GESTION_SIN_TERMINAR',
        titulo: 'La gestión terminó',
        nivel: 'BLOQUEA',
        mensaje: `La gestión termina el ${dia}/${mes}/${anio}. Se cierra a partir del día siguiente.`,
      },
      hoyLaPaz() <= gestion.fecha_fin ? 1 : 0,
    );
  }

  private async cuentas(manager: EntityManager): Promise<Punto> {
    const cuentas = await this.repositorio.cuentasDeResultado(manager);
    return this.automatico(
      {
        codigo: 'CUENTAS_DE_RESULTADO',
        titulo: 'Cuentas de resultado elegidas',
        nivel: 'BLOQUEA',
        mensaje: 'Elige en «Cuentas operativas» la cuenta del resultado de la gestión y la de resultados acumulados.',
      },
      [cuentas.gestion, cuentas.acumulado].filter((cuenta) => !cuenta).length,
    );
  }

  private async manuales(manager: EntityManager, gestion: Gestion): Promise<Punto[]> {
    const filas = (await manager.query(
      `SELECT c.codigo, c.titulo, c.ayuda, m.hecho, m.nota, m.en, ${nombreDe('p')} AS por
         FROM contabilidad.gestion_control c
         LEFT JOIN contabilidad.gestion_control_marca m ON m.codigo = c.codigo AND m.id_gestion = $1
         LEFT JOIN persona.persona p ON p.id_persona = m.por
        WHERE c.activo AND ($2 OR NOT c.solo_primera) ORDER BY c.orden, c.codigo`,
      [gestion.id_gestion, gestion.es_primera],
    )) as Fila[];
    return filas.map((fila) => ({
      codigo: String(fila.codigo),
      titulo: String(fila.titulo),
      tipo: 'MANUAL',
      nivel: 'BLOQUEA',
      estado: fila.hecho ? 'OK' : 'PENDIENTE',
      cantidad: fila.hecho ? 0 : 1,
      importe: null,
      mensaje: String(fila.ayuda),
      ejemplos: [],
      marca: fila.hecho ? { por: fila.por, en: fila.en, nota: fila.nota } : null,
    }));
  }
}
