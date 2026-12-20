import { describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { SessionValidatorService } from './session-validator.service.js';

describe('SessionValidatorService.obtenerIdentidad', () => {
  const service = new SessionValidatorService();

  it('obtiene el sub del contexto de sesión autenticado', async () => {
    await expect(
      service.obtenerIdentidad({ user: { sub: 'usuario-opaco-01' } }),
    ).resolves.toEqual({ sub: 'usuario-opaco-01' });
  });

  it.each([undefined, null, '', '   ', 42])(
    'rechaza un sub ausente o inválido (%s)',
    async (sub) => {
      await expect(
        service.obtenerIdentidad({ user: { sub } }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    },
  );

  it('rechaza cuando la capa externa no estableció user en la petición', async () => {
    await expect(service.obtenerIdentidad()).rejects.toMatchObject({
      response: { error: 'UNAUTHORIZED' },
    });
  });
});

describe('SessionValidatorService.validar', () => {
  const service = new SessionValidatorService();

  it('confirma una identidad establecida por el adaptador de confianza', async () => {
    await expect(
      service.validar({ user: { sub: 'usuario-opaco-01' } }),
    ).resolves.toBe(true);
  });

  it('rechaza una petición sin identidad verificada', async () => {
    await expect(service.validar()).rejects.toMatchObject({
      response: { error: 'UNAUTHORIZED' },
    });
  });
});
