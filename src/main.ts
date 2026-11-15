import { Logger, LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

const LEVELS: LogLevel[] = ['error', 'warn', 'log', 'debug', 'verbose'];

async function bootstrap() {
  const level = (process.env.LOG_LEVEL as LogLevel) ?? 'log';
  const app = await NestFactory.create(AppModule, {
    logger: LEVELS.slice(0, Math.max(LEVELS.indexOf(level), 0) + 1),
  });
  const origins = configureApp(app);

  const port = Number(process.env.PORT) || 3000;
  await app.listen(port, '0.0.0.0');
  const log = new Logger('Bootstrap');
  log.log(
    `Escuchando en puerto ${port} (${process.env.NODE_ENV ?? 'development'})`,
  );
  log.log(`CORS: ${origins.join(', ')}`);
  if (process.env.NODE_ENV !== 'production')
    log.log(`Swagger: http://localhost:${port}/docs`);
}
void bootstrap();
