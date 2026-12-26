import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, DataSourceOptions } from 'typeorm';
import { declararContextoEnConexiones } from '../common/auditoria/contexto-auditoria';
import { ZONA_NEGOCIO } from '../common/utils/fecha-negocio.util';
import { getPositiveInteger } from '../config/runtime-config.util';
import './pg-tipos';
import { SafeSqlLogger } from './safe-sql.logger';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      dataSourceFactory: async (options?: DataSourceOptions) => {
        const dataSource = await new DataSource(options as DataSourceOptions).initialize();
        declararContextoEnConexiones(dataSource);
        return dataSource;
      },
      useFactory: (config: ConfigService) => ({
        type: 'postgres' as const,
        host: config.getOrThrow<string>('PGHOST'),
        port: getPositiveInteger(config, 'PGPORT', 5432),
        username: config.getOrThrow<string>('PGUSER'),
        password: config.getOrThrow<string>('PGPASSWORD'),
        database: config.getOrThrow<string>('PGDATABASE'),
        autoLoadEntities: false,
        entities: [],
        synchronize: false,
        logging: config.get<string>('DB_LOGGING', 'false') === 'true',
        // TypeORM llama a un registrador propio aunque `logging` sea false: solo se pone si se pidió.
        logger: config.get<string>('DB_LOGGING', 'false') === 'true' ? new SafeSqlLogger() : undefined,
        ssl: config.get<string>('PGSSLMODE', 'disable') === 'require'
          ? { rejectUnauthorized: config.get<string>('PGSSL_REJECT_UNAUTHORIZED', 'true') === 'true' }
          : false,
        extra: {
          max: getPositiveInteger(config, 'DB_POOL_MAX', 10),
          min: Number(config.get<string>('DB_POOL_MIN', '1')),
          idleTimeoutMillis: getPositiveInteger(config, 'DB_POOL_IDLE_MS', 30000),
          connectionTimeoutMillis: getPositiveInteger(config, 'DB_POOL_ACQUIRE_MS', 10000),
          statement_timeout: getPositiveInteger(config, 'DB_STATEMENT_TIMEOUT_MS', 15000),
          query_timeout: getPositiveInteger(config, 'DB_QUERY_TIMEOUT_MS', 20000),
          application_name: 'cpa-platform-backend',
          // now(), CURRENT_DATE y los valores por defecto siguen el calendario del centro.
          options: `-c timezone=${ZONA_NEGOCIO}`,
        },
      }),
    }),
  ],
})
export class DatabaseModule {}
