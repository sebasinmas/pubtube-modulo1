import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ServidorAutenticacionM3 {
  cerrar(): Promise<void>;
}

/** Stub HTTP local del contrato de GET /api/auth/me para E2E de M1. */
export async function iniciarM3AuthDePrueba(
  cuentasPorToken: Readonly<Record<string, string>>,
): Promise<ServidorAutenticacionM3> {
  const servidor = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/api/auth/me') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'error' }));
      return;
    }

    const autorizacion = request.headers.authorization;
    const bearer =
      typeof autorizacion === 'string'
        ? /^Bearer\s+([^\s]+)$/i.exec(autorizacion.trim())?.[1]
        : undefined;
    const id = bearer ? cuentasPorToken[bearer] : undefined;
    if (!id) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'error' }));
      return;
    }

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        status: 'ok',
        data: {
          id,
          email: 'cuenta-prueba@example.test',
          displayName: 'Cuenta de prueba',
          role: 'user',
          createdAt: '2026-12-18T13:30:00Z',
        },
      }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    servidor.once('error', reject);
    servidor.listen(0, '127.0.0.1', () => {
      servidor.off('error', reject);
      resolve();
    });
  });

  const address = servidor.address() as AddressInfo;
  const previousBaseUrl = process.env.M3_AUTH_BASE_URL;
  process.env.M3_AUTH_BASE_URL = `http://127.0.0.1:${address.port}`;

  return {
    cerrar: async () => {
      await new Promise<void>((resolve, reject) => {
        servidor.close((error) => (error ? reject(error) : resolve()));
      });
      if (previousBaseUrl === undefined) {
        delete process.env.M3_AUTH_BASE_URL;
      } else {
        process.env.M3_AUTH_BASE_URL = previousBaseUrl;
      }
    },
  };
}
