import { HttpException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { conContextoDelSistema } from '../../common/auditoria/contexto-auditoria';
import { AHORA } from '../agenda/servicios/citas.lectura';
import { DictadoService } from '../agenda/servicios/dictado.service';
import { EnvioService } from './envio/envio.service';
import { GenerarAvisosService } from './generar-avisos.service';

const CADA_MS = 30_000;
const PURGA_CADA_MS = 6 * 60 * 60_000;
/** El turno de la agenda es (6001, 1). Este es el del reloj, y no espera: si otro lo tiene, se salta la vuelta. */
const TURNO_DEL_RELOJ = 'SELECT pg_try_advisory_xact_lock(6001, 2) AS mio';

/**
 * Lo que pasa solo cuando llega la hora: iniciar clases y avisar.
 *
 * Corre dentro de cada API. El turno evita que dos trabajen a la vez, pero nada depende de él para no
 * duplicar: cada inicio vuelve a comprobar el estado y cada aviso tiene su clave en la base. No guarda
 * por dónde iba: cada vuelta mira cómo está la agenda ahora, así que tras una caída se pone al día sola.
 */
@Injectable()
export class RelojService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RelojService.name);
  private readonly activo: boolean;
  private intervalo?: NodeJS.Timeout;
  private enMarcha?: Promise<unknown>;
  private enviando?: Promise<unknown>;
  private detenido = false;
  private ultimaPurga = 0;

  constructor(
    private readonly dataSource: DataSource,
    private readonly dictado: DictadoService,
    private readonly avisos: GenerarAvisosService,
    private readonly envios: EnvioService,
    config: ConfigService,
  ) {
    this.activo = config.get<string>('RELOJ_ACTIVO', 'si') === 'si' && config.get<string>('NODE_ENV') !== 'test';
  }

  onApplicationBootstrap(): void {
    if (this.activo) this.arrancar();
    else this.logger.log('Reloj apagado: las clases no inician solas ni se avisa.');
  }

  arrancar(): void {
    this.intervalo = setInterval(() => this.tic(), CADA_MS);
  }

  /** Cierre ordenado: no empieza nada más y espera a que lo que está en marcha suelte la base. */
  async onModuleDestroy(): Promise<void> {
    this.detenido = true;
    clearInterval(this.intervalo);
    await Promise.all([this.enMarcha, this.enviando]);
  }

  /** Una vuelta. Devuelve `false` si el turno lo tenía otro servidor. */
  vuelta(): Promise<boolean> {
    return conContextoDelSistema('Reloj de la agenda', () =>
      this.dataSource.transaction(async (candado) => {
        const [turno] = (await candado.query(TURNO_DEL_RELOJ)) as Array<{ mio: boolean }>;
        // El trabajo usa otras conexiones: esta transacción solo sostiene el turno.
        if (turno.mio) await this.trabajar();
        return turno.mio;
      }),
    );
  }

  /** Habla con internet: va fuera de la vuelta y del turno. Cada envío lo aparta un solo servidor. */
  enviar(): Promise<void> {
    return conContextoDelSistema('Envío de avisos', () =>
      this.paso('enviar avisos', () => this.envios.enviar(null, this.seguir)),
    );
  }

  private readonly seguir = () => !this.detenido;

  private tic(): void {
    // Una vuelta lenta no se junta con la siguiente. Los envíos van aparte: si un servicio de avisos no
    // responde, las clases siguen iniciando a su hora.
    if (this.enMarcha) return;
    this.enMarcha = this.vuelta()
      .catch((error: Error) => this.logger.warn(`Una vuelta del reloj no terminó: ${error.message}`))
      .finally(() => {
        this.enMarcha = undefined;
        this.enviando ??= this.enviar().finally(() => (this.enviando = undefined));
      });
  }

  private async trabajar(): Promise<void> {
    await this.paso('iniciar clases de curso', () => this.iniciarSesiones());
    await this.paso('iniciar citas', () => this.iniciarCitas());
    await this.paso('corregir avisos', () => this.avisos.corregir());
    await this.paso('generar avisos', () => this.avisos.generar(this.seguir));
    if (Date.now() - this.ultimaPurga < PURGA_CADA_MS) return;
    this.ultimaPurga = Date.now();
    await this.paso('purgar avisos', () => this.avisos.purgar());
  }

  /** «En curso» no dice que se dictó: la asistencia la toma una persona y de ahí se paga. */
  private async iniciarSesiones(): Promise<void> {
    const enHora = `estado = 'Programada' AND estado_registro IS NOT FALSE
      AND fecha + hora_inicio_real <= ${AHORA} AND fecha + hora_fin_real > ${AHORA}`;
    await this.cadaUna(
      `SELECT id_clase_curso::text AS id FROM servicios_educativos.clase_curso
        WHERE fecha = ${AHORA}::date AND ${enHora} ORDER BY hora_inicio_real, id_clase_curso`,
      (id) =>
        this.dataSource.query(
          `UPDATE servicios_educativos.clase_curso
              SET estado = 'En curso', iniciada_en = ${AHORA}, id_usuario_modificacion = NULL
            WHERE id_clase_curso = $1 AND ${enHora}`,
          [id],
        ),
    );
  }

  private iniciarCitas(): Promise<void> {
    return this.cadaUna(
      `SELECT id_cita::text AS id FROM servicios_educativos.cita
        WHERE estado = 'PROGRAMADA' AND estado_registro = 'Activo' AND inicio <= ${AHORA} AND fin > ${AHORA}
          AND inicio >= ${AHORA}::date ORDER BY inicio, id_cita`,
      (id) => this.dictado.iniciarSola(id),
    );
  }

  /** Cada clase en su propia transacción: la que falla queda como estaba y no frena a las demás. */
  private async cadaUna(cuales: string, hacer: (id: string) => Promise<unknown>): Promise<void> {
    for (const { id } of (await this.dataSource.query(cuales)) as Array<{ id: string }>) {
      if (this.detenido) return;
      try {
        await hacer(id);
      } catch (error) {
        // Un mes cerrado es una regla, no una falla: coordinación recibe «clase sin iniciar».
        const { message } = error as Error;
        if (error instanceof HttpException) this.logger.debug(`La clase ${id} no inició sola: ${message}`);
        else this.logger.warn(`La clase ${id} no inició sola: ${message}`);
      }
    }
  }

  private async paso(nombre: string, hacer: () => Promise<unknown>): Promise<void> {
    if (this.detenido) return;
    try {
      await hacer();
    } catch (error) {
      this.logger.warn(`El reloj no pudo ${nombre}: ${(error as Error).message}`);
    }
  }
}
