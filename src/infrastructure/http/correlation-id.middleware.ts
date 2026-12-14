import { Injectable, type NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Propaga `x-correlation-id` en las respuestas HTTP para trazabilidad
 * extremo a extremo entre PubTube-ui, API Gateway (M4) y Módulo 1.
 */
@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const raw = req.headers['x-correlation-id'];
    const incoming = Array.isArray(raw) ? raw[0] : raw;
    const correlationId = incoming?.trim() || randomUUID();

    res.setHeader('x-correlation-id', correlationId);
    next();
  }
}
