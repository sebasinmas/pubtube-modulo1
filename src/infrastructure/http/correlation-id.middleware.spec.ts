import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';
import { CorrelationIdMiddleware } from './correlation-id.middleware.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function crearMocksHttp(header?: string | string[]) {
  const req = {
    headers: header === undefined ? {} : { 'x-correlation-id': header },
  } as unknown as Request;
  const setHeader = vi.fn();
  const res = { setHeader } as unknown as Response;
  const next = vi.fn();
  return { req, res, next, setHeader };
}

describe('CorrelationIdMiddleware', () => {
  const middleware = new CorrelationIdMiddleware();

  it('propaga el header x-correlation-id entrante en la respuesta', () => {
    const corrId = '11111111-1111-4111-8111-111111111111';
    const { req, res, next, setHeader } = crearMocksHttp(` ${corrId} `);

    middleware.use(req, res, next);

    expect(setHeader).toHaveBeenCalledWith('x-correlation-id', corrId);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('toma el primer valor cuando el header llega repetido como arreglo', () => {
    const { req, res, next, setHeader } = crearMocksHttp([
      'corr-gw-1',
      'corr-gw-2',
    ]);

    middleware.use(req, res, next);

    expect(setHeader).toHaveBeenCalledWith('x-correlation-id', 'corr-gw-1');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('genera un UUID válido cuando no viene x-correlation-id', () => {
    const { req, res, next, setHeader } = crearMocksHttp(undefined);

    middleware.use(req, res, next);

    expect(setHeader).toHaveBeenCalledWith(
      'x-correlation-id',
      expect.stringMatching(UUID_REGEX),
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('genera un UUID válido cuando x-correlation-id llega en blanco', () => {
    const { req, res, next, setHeader } = crearMocksHttp('   ');

    middleware.use(req, res, next);

    expect(setHeader).toHaveBeenCalledWith(
      'x-correlation-id',
      expect.stringMatching(UUID_REGEX),
    );
    expect(next).toHaveBeenCalledTimes(1);
  });
});
