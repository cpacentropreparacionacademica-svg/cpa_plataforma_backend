import { HttpStatus, Injectable } from '@nestjs/common';
import { ROL_TUTOR } from '../../common/permisos/roles.catalogo';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { AdministracionLifecycleService } from '../administracion/administracion-lifecycle.service';
import { AccesoService } from '../personas/acceso.service';
import { PersonasLifecycleService } from '../personas/personas-lifecycle.service';
import { Cuerpo } from './dominio/cuerpo';
import { nombreDe, yaEs } from './familias.service';
import { PersonasParecidasService } from './personas-parecidas.service';
import { activo, Fila, RegistroService, Tarea } from './registro.service';

/** Lo que gana un tutor por hora mientras nadie acuerde otra cosa. */
const PAGO_POR_HORA = '25';
const FRECUENCIAS = ['MENSUAL', 'QUINCENAL', 'SEMANAL'] as const;

/** Quienes trabajan en el centro: tutores con su acceso y personal con su sueldo. */
@Injectable()
export class EquipoService {
  constructor(
    private readonly registro: RegistroService,
    private readonly parecidas: PersonasParecidasService,
    private readonly altas: PersonasLifecycleService,
    private readonly empleados: AdministracionLifecycleService,
    private readonly accesos: AccesoService,
  ) {}

  async registrarTutor(datos: unknown, solicitud: SolicitudIdempotente) {
    // La clave temporal no entra en la respuesta guardada para repeticiones: solo la ve este envío.
    let clave: unknown;
    const data = await this.registro.ejecutar('tutor', datos, solicitud, async (tarea, cuerpo) => {
      clave = undefined;
      const ficha = cuerpo.parte('tutor') ?? cuerpo.falta('tutor', 'Faltan los datos de tutor.');
      const especialidad = ficha.opcionObligatoria(
        'tipo_estudiante_especialidad',
        ['COLEGIAL', 'UNIVERSITARIO'],
        'Elige a quién enseña.',
      );
      const tutor: Fila = {
        tipo_estudiante_especialidad: especialidad,
        nivel_estudiante_especialidad:
          especialidad === 'COLEGIAL'
            ? ficha.opcionObligatoria('nivel_estudiante_especialidad', ['PRIMARIA', 'SECUNDARIA'], 'Elige el nivel.')
            : undefined,
        nivel_experiencia: ficha.opcion('nivel_experiencia', ['RECLUTA', 'EXPERIMENTADO', 'SENIOR']) ?? 'RECLUTA',
      };
      const pago = ficha.decimal('pago_por_hora', { positivo: true }) ?? (await this.pagoPorDefecto(tarea));
      if (pago) tutor.pago_por_hora = pago;
      const acceso = cuerpo.parte('acceso');
      const usuario = acceso?.textoObligatorio('nombre_usuario', 60, 'Escribe el nombre de usuario.');

      const persona = await this.parecidas.resolver(tarea, cuerpo.parte('persona') ?? cuerpo);
      if (persona.id_persona) await this.exigirSinFicha(tarea, 'persona.persona_tutor', persona.id_persona, 'tutor');
      const alta = await this.altas.altaTutor(tarea.manager, { persona, tutor }, tarea.actor);
      const idPersona = String(alta.persona.id_persona);
      if (usuario) {
        await this.registro.exigir(tarea, 'PERSONAS.USUARIO.REGISTRAR', 'dar acceso a otras personas');
        await this.exigirSinAcceso(tarea, acceso!, idPersona);
        const cuenta = await this.accesos.crearUsuario(
          tarea.manager,
          { idPersona, nombreUsuario: usuario, roles: [ROL_TUTOR] },
          tarea.actor,
        );
        clave = (cuenta as Fila).clave_temporal;
      }
      return {
        id_persona: idPersona,
        id_tutor: String(alta.tutor.id_tutor),
        nombre: nombreDe(alta.persona),
        pago_por_hora: alta.tutor.pago_por_hora ?? null,
        acceso: usuario ? { nombre_usuario: usuario } : null,
        avisos: alta.warnings,
      };
    });
    return {
      success: true,
      message: `${data.nombre} quedó registrado como tutor.`,
      data: clave && data.acceso ? { ...data, acceso: { ...data.acceso, clave_temporal: clave } } : data,
    };
  }

  async registrarPersonal(datos: unknown, solicitud: SolicitudIdempotente) {
    const data = await this.registro.ejecutar('personal', datos, solicitud, async (tarea, cuerpo) => {
      const ficha = cuerpo.parte('empleado') ?? cuerpo.falta('empleado', 'Faltan los datos del trabajo.');
      const empleado = {
        fecha_ingreso: ficha.fecha('fecha_ingreso') ?? hoyLaPaz(),
        tipo_contrato: ficha.opcion('tipo_contrato', ['INDEFINIDO', 'PLAZO_FIJO', 'HONORARIOS']) ?? 'INDEFINIDO',
        jornada: ficha.opcion('jornada', ['FULL_TIME', 'PART_TIME']) ?? 'FULL_TIME',
        id_sucursal: ficha.id('id_sucursal'),
      };
      const sueldo = this.leerSueldo(cuerpo.parte('sueldo') ?? cuerpo.falta('sueldo', 'Falta el cargo y cuánto gana.'));
      await this.registro.exigir(tarea, 'ADMINISTRACION.EMPLEADO_POSICION_PAGO.CREATE', 'fijar el sueldo del personal');

      const persona = await this.parecidas.resolver(tarea, cuerpo.parte('persona') ?? cuerpo);
      if (persona.id_persona)
        await this.exigirSinFicha(tarea, 'administracion.empleado', persona.id_persona, 'personal');
      const alta = await this.empleados.altaEmpleado(tarea.manager, { persona, empleado }, tarea.actor);
      const [cargo] = (await tarea.manager.query(
        `WITH nuevo AS (
           INSERT INTO administracion.empleado_posicion_pago
             (id_empleado, id_posicion, vigente_desde, tipo_esquema_pago, frecuencia_pago, sueldo_mensual, pago_por_hora, id_usuario_creador)
           SELECT $1, p.id_posicion, $3, $4, $5, $6, $7, $8 FROM administracion.posicion p
            WHERE p.id_posicion = $2 AND ${activo('p')}
           RETURNING id_posicion
         ) SELECT p.nombre FROM nuevo JOIN administracion.posicion p USING (id_posicion)`,
        [
          alta.empleado.id_empleado,
          sueldo.id_posicion,
          empleado.fecha_ingreso,
          sueldo.forma,
          sueldo.frecuencia,
          sueldo.forma === 'SUELDO' ? sueldo.monto : null,
          sueldo.forma === 'POR_HORA' ? sueldo.monto : null,
          tarea.actor ?? null,
        ],
      )) as Fila[];
      if (!cargo) {
        throw cuerpo.error(
          'sueldo.id_posicion',
          'El cargo elegido ya no está disponible.',
          'REFERENCIA_INEXISTENTE',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      return {
        id_persona: String(alta.persona.id_persona),
        id_empleado: String(alta.empleado.id_empleado),
        nombre: nombreDe(alta.persona),
        cargo: cargo.nombre,
        avisos: alta.warnings,
      };
    });
    return { success: true, message: `${data.nombre} quedó registrado.`, data };
  }

  private leerSueldo(cuerpo: Cuerpo) {
    return {
      id_posicion: cuerpo.idObligatorio('id_posicion', 'Elige el cargo.'),
      forma: cuerpo.opcion('forma', ['SUELDO', 'POR_HORA']) ?? 'SUELDO',
      monto: cuerpo.decimalObligatorio('monto', 'Escribe cuánto gana.', { positivo: true }),
      frecuencia: cuerpo.opcion('frecuencia', FRECUENCIAS) ?? 'MENSUAL',
    };
  }

  /** Mientras la ficha exija un importe se pone el del centro; si admite no tenerlo, manda la tarifa general. */
  private async pagoPorDefecto({ manager }: Tarea): Promise<string | undefined> {
    const [{ obligatorio }] = (await manager.query(
      `SELECT attnotnull AS obligatorio FROM pg_attribute
        WHERE attrelid = 'persona.persona_tutor'::regclass AND attname = 'pago_por_hora'`,
    )) as Fila[];
    return obligatorio ? PAGO_POR_HORA : undefined;
  }

  private async exigirSinAcceso({ manager }: Tarea, acceso: Cuerpo, idPersona: string): Promise<void> {
    const cuentas = (await manager.query(`SELECT 1 FROM persona.persona_usuario WHERE id_persona = $1`, [
      idPersona,
    ])) as unknown[];
    if (!cuentas.length) return;
    throw acceso.error(
      'nombre_usuario',
      'Esta persona ya entra al sistema. Regístrala sin darle acceso y agrégale el rol Tutor en Personas con acceso.',
      'YA_TIENE_ACCESO',
      HttpStatus.CONFLICT,
    );
  }

  private async exigirSinFicha({ manager }: Tarea, tabla: string, idPersona: unknown, que: string): Promise<void> {
    const filas = (await manager.query(`SELECT 1 FROM ${tabla} WHERE id_persona = $1`, [idPersona])) as unknown[];
    if (filas.length) throw yaEs(que);
  }
}
