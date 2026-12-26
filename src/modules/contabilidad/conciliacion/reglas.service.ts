import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { Fila, invalido, leerId } from '../gestion/gestion.comun';
import { nombreDe } from '../gestion/gestion.repository';
import { CLASES, exigirCuentaDeLaClase } from './clases-de-asiento';
import { leerCuenta } from './conciliacion.comun';
import { limpiar, normalizar } from './texto';

const REGLA = `SELECT r.id_regla::text, r.tipo, r.patron, r.id_persona::text, ${nombreDe('p')} AS persona, r.clase, r.id_cuenta::text,
         c.codigo AS codigo_cuenta, c.nombre_cuenta, r.veces, r.origen, r.usado_en
    FROM contabilidad.conciliacion_regla r LEFT JOIN persona.persona p ON p.id_persona = r.id_persona
    LEFT JOIN contabilidad.cuenta c ON c.id_cuenta = r.id_cuenta`;

/** Lo aprendido se puede ver, corregir y borrar. Las reglas solo proponen: ninguna concilia ni asienta sola. */
@Injectable()
export class ReglasService {
  constructor(private readonly dataSource: DataSource) {}

  async listar() {
    const data = await this.dataSource.query(
      `${REGLA} WHERE r.activa ORDER BY r.tipo, r.patron, r.id_regla LIMIT 5000`,
    );
    return { success: true, data };
  }

  async editar(idRegla: string, body: Fila) {
    const id = leerId(idRegla, 'id_regla');
    const patron = normalizar(body?.patron).slice(0, 120).trim();
    if (patron.length < 3)
      throw invalido('patron', 'Escribe las palabras que tiene que traer el detalle.', 'DATO_OBLIGATORIO');
    const [previa] = (await this.dataSource.query(
      `SELECT tipo FROM contabilidad.conciliacion_regla WHERE id_regla = $1`,
      [id],
    )) as Array<{ tipo: string }>;
    if (!previa) throw new NotFoundException('No existe esa regla.');
    const esPagador = previa.tipo === 'PAGADOR';
    const clase = esPagador ? null : String(body?.clase ?? '').toUpperCase();
    if (clase !== null && !CLASES[clase])
      throw invalido('clase', `Elige una de estas: ${Object.keys(CLASES).join(', ')}.`);
    const persona = esPagador ? leerId(body?.id_persona, 'id_persona') : null;
    const cuenta = esPagador ? null : leerId(body?.id_cuenta, 'id_cuenta');
    if (clase && cuenta) await exigirCuentaDeLaClase(this.dataSource.manager, clase, cuenta);
    try {
      await this.dataSource.query(
        `UPDATE contabilidad.conciliacion_regla SET patron = $2, id_persona = $3, clase = $4, id_cuenta = $5, origen = 'EDITADA' WHERE id_regla = $1`,
        [id, patron, persona, clase, cuenta],
      );
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
    const [data] = (await this.dataSource.query(`${REGLA} WHERE r.id_regla = $1`, [id])) as Fila[];
    return { success: true, message: 'Regla actualizada.', data };
  }

  async eliminar(idRegla: string) {
    const [, borradas] = (await this.dataSource.query(
      `DELETE FROM contabilidad.conciliacion_regla WHERE id_regla = $1`,
      [leerId(idRegla, 'id_regla')],
    )) as [unknown, number];
    if (!borradas) throw new NotFoundException('No existe esa regla.');
    return { success: true, message: 'Regla borrada. No se volverá a proponer.' };
  }

  async marcarAviso(idCuenta: string, body: Fila, usuario?: string) {
    const cuenta = await leerCuenta(this.dataSource.manager, idCuenta);
    const clave = String(body?.clave ?? '');
    if (!/^[A-Z_]{3,40}:[0-9a-f]{24}$/.test(clave)) throw invalido('clave', 'El aviso indicado no es válido.');
    const nota = limpiar(body?.nota, 300);
    if (nota.length < 3) throw invalido('nota', 'Escribe qué encontraste al revisarlo.', 'DATO_OBLIGATORIO');
    await this.dataSource.query(
      `INSERT INTO contabilidad.conciliacion_aviso_visto (id_cuenta_bancaria, clave, nota, por) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id_cuenta_bancaria, clave) DO UPDATE SET nota = EXCLUDED.nota, por = EXCLUDED.por, en = now()`,
      [cuenta.id, clave, nota, usuario ?? null],
    );
    return { success: true, message: 'Aviso revisado.' };
  }
}
