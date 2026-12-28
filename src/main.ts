import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';
import { AllExceptionsFilter } from './infrastructure/http/all-exceptions.filter.js';

const logger = new Logger('Bootstrap');

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  // SIGTERM/SIGINT: drena la mensajería antes de salir.
  app.enableShutdownHooks();
  app.enableCors({
    origin: true,
    exposedHeaders: ['x-correlation-id'],
  });

  // Captura excepciones inesperadas no HTTP sin alterar contratos HttpException.
  app.useGlobalFilters(new AllExceptionsFilter());

  // Habilita la validación declarativa de los DTOs (class-validator) y
  // excluye propiedades no declaradas en ellos (US-A2).
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
  const config = new DocumentBuilder()
    .setTitle('PubTube Módulo 1 — Gestión de Contenidos')
    .setDescription(
      'API REST del Módulo 1 de PubTube: carga resumible, miniaturas, metadatos versionados, máquina de estados y catálogo paginado.',
    )
    .setVersion('1.0')
    .build();
  SwaggerModule.setup('api/docs', app, () =>
    SwaggerModule.createDocument(app, config),
  );

  const port = process.env.PORT ?? process.env.API_PORT ?? 3000;
  await app.listen(port, '0.0.0.0');

  const url = await app.getUrl();
  logger.log(`API PubTube Módulo 1 escuchando en ${url}`);
  logger.log(`Documentación Swagger disponible en ${url}/api/docs`);
}

void bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  logger.error(`Error fatal al iniciar la aplicación: ${message}`, stack);
  process.exit(1);
});
