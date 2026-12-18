import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';

/**
 * Filtro global para capturar excepciones inesperadas no HTTP y evitar
 * la exposición de detalles internos o stacktraces en producción.
 * Los errores `HttpException` se delegan preservando su contrato original.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      response
        .status(status)
        .json(
          typeof body === 'string'
            ? { statusCode: status, message: body }
            : body,
        );
      return;
    }

    const correlationId = this.extraerCorrelationId(request, response);
    const errorMessage =
      exception instanceof Error ? exception.message : String(exception);
    const stack = exception instanceof Error ? exception.stack : undefined;

    this.logger.error(
      `Error inesperado [${request.method} ${request.url}] [CorrelationID: ${correlationId}]: ${errorMessage}`,
      stack,
    );

    const esProduccion = process.env.NODE_ENV === 'production';

    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: esProduccion ? 'Error interno del servidor' : errorMessage,
    });
  }

  private extraerCorrelationId(request: Request, response: Response): string {
    const rawHeader = request.headers['x-correlation-id'];
    const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (headerValue?.trim()) {
      return headerValue.trim();
    }

    const responseHeader = response.getHeader('x-correlation-id');
    if (typeof responseHeader === 'string' && responseHeader.trim()) {
      return responseHeader.trim();
    }

    return 'N/A';
  }
}
