import { Logger as NestLogger } from '@nestjs/common';
import { Logger } from 'typeorm';

/**
 * Registro SQL para DB_LOGGING=true. El de TypeORM imprime también los parámetros, y con
 * ellos hashes de clave, códigos y datos personales. Aquí solo sale la sentencia.
 */
export class SafeSqlLogger implements Logger {
  private readonly logger = new NestLogger('SQL');

  logQuery(query: string): void {
    this.logger.log(query);
  }

  logQueryError(error: string | Error, query: string): void {
    const code = (error as { code?: string })?.code ?? 'sin código';
    this.logger.error(`Consulta fallida [${code}]: ${query}`);
  }

  logQuerySlow(time: number, query: string): void {
    this.logger.warn(`Consulta lenta (${time} ms): ${query}`);
  }

  logSchemaBuild(message: string): void {
    this.logger.log(message);
  }

  logMigration(message: string): void {
    this.logger.log(message);
  }

  log(level: 'log' | 'info' | 'warn', message: unknown): void {
    if (level === 'warn') this.logger.warn(message);
    else this.logger.log(message);
  }
}
