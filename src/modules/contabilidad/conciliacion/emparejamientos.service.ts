import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { conflicto, exigirSolicitud, Fila, invalido, leerId, leerMotivo } from '../gestion/gestion.comun';
import { nombreDe } from '../gestion/gestion.repository';
import { construirPaginacion, parsePaginacion } from '../reportes/reportes-query.util';
import { aprenderPagadores, olvidarPagadores } from './aprendizaje';
import { CAMBIO_MIENTRAS_TANTO, leerCuenta, leerIds, leerLista } from './conciliacion.comun';
import { EmparejamientosRepository, GrupoNuevo } from './emparejamientos.repository';
import { rotulosDe } from './fuentes';
import { claveDe } from './motor/avisos';
import { PropuestasService } from './propuestas.service';

const MAX_GRUPOS = 200;

/** Confirmar y deshacer emparejamientos. Nada de esto crea ni cambia asientos. */
@Injectable()
export class EmparejamientosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly propuestas: PropuestasService,
    private readonly repository: EmparejamientosRepository,
  ) {}

  /** Todos los seguros de una vez: exactamente los que la persona tenía en pantalla. */
  async confirmarSeguros(idCuenta: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const huella = String(body?.huella ?? '');
    const excepto = Array.isArray(body?.excepto) ? body.excepto.slice(0, 5000).map(String) : [];
    if (!huella) throw invalido('huella', 'Vuelve a cargar las propuestas.', 'DATO_OBLIGATORIO');
    const contenido = { idCuenta, huella, excepto };
    return this.idempotencia.ejecutar('conciliacion.seguros', solicitud, contenido, async (manager) => {
      const cuenta = await leerCuenta(manager, idCuenta, true);
      const calculo = await this.propuestas.calcular(manager, cuenta);
      if (calculo.huella !== huella) throw conflicto('PROPUESTAS_DESACTUALIZADAS', CAMBIO_MIENTRAS_TANTO);
      const elegidas = calculo.seguras.filter(({ clave }) => !excepto.includes(clave));
      const grupos = elegidas.map(({ banco, libro, puntaje, razones }) => ({
        banco,
        libro,
        puntaje,
        razones,
        origen: 'SEGURO' as const,
      }));
      const creados = await this.repository.crear(manager, cuenta.id, grupos, usuario);
      await aprenderPagadores(manager, creados, usuario);
      return this.respuesta(creados.length);
    });
  }

  /** Parejas elegidas por una persona, propuestas o no. */
  async emparejar(idCuenta: string, body: Fila, solicitud: SolicitudIdempotente) {
    const usuario = exigirSolicitud(solicitud);
    const pedidos = leerLista(body?.grupos, 'grupos', MAX_GRUPOS).map((grupo, index) => {
      const [banco, libro] = [leerIds(grupo.banco, 'banco'), leerIds(grupo.libro, 'libro')];
      if (banco.length + libro.length < 2) {
        throw invalido('grupos', 'Elige al menos dos movimientos que sumen lo mismo.', undefined, index);
      }
      return { banco, libro };
    });
    for (const lado of ['banco', 'libro'] as const) {
      const ids = pedidos.flatMap((pedido) => pedido[lado]);
      if (new Set(ids).size !== ids.length) throw invalido('grupos', 'Un movimiento está en dos grupos a la vez.');
    }
    return this.idempotencia.ejecutar('conciliacion.emparejar', solicitud, { idCuenta, pedidos }, async (manager) => {
      const cuenta = await leerCuenta(manager, idCuenta, true);
      const { resultado } = await this.propuestas.calcular(manager, cuenta);
      const propuestas = new Map(resultado.propuestas.map((propuesta) => [propuesta.clave, propuesta]));
      // El nivel lo dice el sistema, no la pantalla: así el rastro cuenta lo que de verdad se propuso.
      const grupos = pedidos.map(({ banco, libro }): GrupoNuevo => {
        const propuesta = propuestas.get(claveDe(...[...banco].sort(), '/', ...[...libro].sort()));
        if (!propuesta) return { banco, libro, origen: 'MANUAL', puntaje: null, razones: [] };
        return { banco, libro, origen: propuesta.nivel, puntaje: propuesta.puntaje, razones: propuesta.razones };
      });
      const creados = await this.repository.crear(manager, cuenta.id, grupos, usuario);
      await aprenderPagadores(manager, creados, usuario);
      return this.respuesta(creados.length, creados);
    });
  }

  /** Uno solo o, con `todoElLote`, todo lo que se confirmó en el mismo paso y sigue vigente. */
  async deshacer(idGrupo: string, body: Fila, solicitud: SolicitudIdempotente, todoElLote = false) {
    const usuario = exigirSolicitud(solicitud);
    const id = leerId(idGrupo, 'id_grupo');
    const motivo = leerMotivo(body?.motivo);
    const operacion = todoElLote ? 'conciliacion.deshacer.lote' : 'conciliacion.deshacer';
    return this.idempotencia.ejecutar(operacion, solicitud, { id, motivo }, async (manager) => {
      const [grupo] = (await manager.query(
        `SELECT id_cuenta_bancaria::text AS cuenta FROM contabilidad.conciliacion_grupo WHERE id_grupo = $1`,
        [id],
      )) as Array<{ cuenta: string }>;
      if (!grupo) throw new NotFoundException('No existe ese emparejamiento.');
      await leerCuenta(manager, grupo.cuenta, true);
      const [deshechos] = (await manager.query(
        `UPDATE contabilidad.conciliacion_grupo g SET vigente = false, deshecho_por = $2, deshecho_en = now(), motivo = $3
           FROM contabilidad.conciliacion_grupo e
          WHERE e.id_grupo = $1 AND g.vigente AND g.id_cuenta_bancaria = e.id_cuenta_bancaria
            AND (g.id_grupo = $1 OR ($4::boolean AND g.confirmado_en = e.confirmado_en AND g.confirmado_por = e.confirmado_por))
          RETURNING g.id_grupo::text AS id`,
        [id, usuario, motivo, todoElLote],
      )) as [Array<{ id: string }>, number];
      if (!deshechos.length) throw conflicto('YA_DESHECHO', 'Ese emparejamiento ya estaba deshecho.');
      await olvidarPagadores(
        manager,
        deshechos.map((deshecho) => deshecho.id),
      );
      const varios = `Se deshicieron ${deshechos.length} emparejamientos.`;
      return {
        success: true,
        message: `${deshechos.length === 1 ? 'Emparejamiento deshecho.' : varios} Los movimientos vuelven a estar pendientes.`,
        data: { id_grupo: id, ...(todoElLote ? { deshechos: deshechos.length } : {}) },
      };
    });
  }

  async listar(idCuenta: string, query: Fila) {
    const { manager } = this.dataSource;
    const cuenta = await leerCuenta(manager, idCuenta);
    const paginacion = parsePaginacion(query);
    const deshechos = query.estado === 'DESHECHO';
    const [{ total }] = (await manager.query(
      `SELECT COUNT(*)::int AS total FROM contabilidad.conciliacion_grupo WHERE id_cuenta_bancaria = $1 AND vigente = $2`,
      [cuenta.id, !deshechos],
    )) as Array<{ total: number }>;
    const filas = (await manager.query(
      `SELECT g.id_grupo::text, g.hasta::text, g.origen, g.puntaje, g.razones, g.confirmado_en, ${nombreDe('p')} AS confirmado_por,
              g.deshecho_en, ${nombreDe('d')} AS deshecho_por, g.motivo, g.vigente AND g.hasta > COALESCE($5::date, '-infinity') AS se_puede_deshacer,
              (SELECT COUNT(*)::int FROM contabilidad.conciliacion_grupo o WHERE g.vigente AND o.vigente
                  AND o.id_cuenta_bancaria = g.id_cuenta_bancaria AND o.confirmado_en = g.confirmado_en AND o.confirmado_por = g.confirmado_por) AS del_lote,
              (SELECT COALESCE(json_agg(json_build_object('id', m.id_movimiento_banco::text, 'fecha', m.fecha, 'importe', m.importe::text,
                        'referencia', m.referencia, 'detalle', m.detalle) ORDER BY m.fecha, m.id_movimiento_banco), '[]')
                 FROM contabilidad.conciliacion_item i JOIN contabilidad.movimiento_banco m USING (id_movimiento_banco) WHERE i.id_grupo = g.id_grupo) AS banco,
              (SELECT COALESCE(json_agg(json_build_object('id', l.id_movimiento::text, 'id_transaccion', t.id_transaccion::text,
                        'fecha', t.fecha_transaccion, 'importe', (l.debe - l.haber)::text, 'glosa', t.glosa) ORDER BY t.fecha_transaccion, l.id_movimiento), '[]')
                 FROM contabilidad.conciliacion_item i JOIN contabilidad.transaccion_movimiento_cuenta l USING (id_movimiento)
                 JOIN contabilidad.transaccion t ON t.id_transaccion = l.id_transaccion WHERE i.id_grupo = g.id_grupo) AS libro
         FROM contabilidad.conciliacion_grupo g JOIN persona.persona p ON p.id_persona = g.confirmado_por
         LEFT JOIN persona.persona d ON d.id_persona = g.deshecho_por
        WHERE g.id_cuenta_bancaria = $1 AND g.vigente = $2 ORDER BY g.id_grupo DESC LIMIT $3 OFFSET $4`,
      [cuenta.id, !deshechos, paginacion.pageSize, paginacion.offset, cuenta.conciliado_hasta],
    )) as Array<Fila & { libro: Array<{ id_transaccion: string }> }>;
    const asientos = filas.flatMap(({ libro }) => libro.map(({ id_transaccion }) => id_transaccion));
    const rotulos = await rotulosDe(manager, [...new Set(asientos)]);
    for (const fila of filas) fila.libro = fila.libro.map((l) => ({ ...l, ...rotulos.get(l.id_transaccion) }));
    return { success: true, data: { filas, paginacion: construirPaginacion(paginacion, total) } };
  }

  private respuesta(cuantos: number, ids?: string[]) {
    const message = cuantos === 1 ? 'Se concilió 1 emparejamiento.' : `Se conciliaron ${cuantos} emparejamientos.`;
    return { success: true, message, data: { conciliados: cuantos, ...(ids ? { ids } : {}) } };
  }
}
