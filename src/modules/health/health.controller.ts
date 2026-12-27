import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Public } from '../../common/decorators/public.decorator';
import { RedisService } from '../../common/services/redis.service';

interface Lista {
  status: 'ready';
  redis: 'ok' | 'caido' | 'sin_usar';
  timestamp: string;
}

@Controller()
export class HealthController {
  constructor(private readonly dataSource: DataSource, private readonly redis: RedisService) {}

  @Public()
  @Get('health/live')
  live(): { status: 'ok'; timestamp: string } {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  /** Sin base de datos no se atiende. Sin Redis sí: los límites de intentos pasan a memoria, y se informa aparte. */
  @Public()
  @Get('health/ready')
  async ready(): Promise<Lista> {
    if (!(await this.checkDatabase())) {
      throw new ServiceUnavailableException('La aplicación todavía no está lista para recibir tráfico.');
    }
    return { status: 'ready', redis: await this.checkRedis(), timestamp: new Date().toISOString() };
  }

  @Public()
  @Get('health')
  async legacyHealth(): Promise<Lista> {
    return this.ready();
  }

  private async checkRedis(): Promise<Lista['redis']> {
    if (!this.redis.isEnabled()) return 'sin_usar';
    return (await this.redis.ping()) ? 'ok' : 'caido';
  }

  private async checkDatabase(): Promise<boolean> {
    try {
      await this.dataSource.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }
}
