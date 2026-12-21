import { describe, it, expect, afterEach } from 'vitest';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRpcClient } from './rpc-client.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) {
      await cleanup();
    }
  }
});

function listen(server: HttpServer | NetServer, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve(address.port);
      } else {
        reject(new Error('Failed to determine server port'));
      }
    });
  });
}

function closeServer(server: HttpServer | NetServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function generateSelfSignedCert(): { key: string; cert: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-client-ca-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
    dir,
  };
}

describe('rpc-client transport', () => {
  describe('proxy support', () => {
    it('routes requests through HTTPS_PROXY', async () => {
      const target = createHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'direct' }));
      });
      const targetPort = await listen(target);
      cleanups.push(() => closeServer(target));

      const proxiedRequests: string[] = [];
      const proxy = createHttpServer((req, res) => {
        proxiedRequests.push(req.url ?? '');
        const upstream = createHttpServer((_upReq, upRes) => {
          upRes.writeHead(200, { 'content-type': 'application/json' });
          upRes.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'proxied' }));
        });
        upstream.listen(0, '127.0.0.1', () => {
          const address = upstream.address();
          const upstreamPort = address && typeof address === 'object' ? address.port : 0;
          const forward = createHttpServer((_fReq, fRes) => {
            fRes.writeHead(200, { 'content-type': 'application/json' });
            fRes.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'proxied' }));
          });
          forward.listen(0, '127.0.0.1', () => {
            const fAddress = forward.address();
            const fPort = fAddress && typeof fAddress === 'object' ? fAddress.port : 0;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'proxied' }));
            forward.close();
            upstream.close();
            void fPort;
            void upstreamPort;
          });
        });
      });
      const proxyPort = await listen(proxy);
      cleanups.push(() => closeServer(proxy));

      const previousHttpsProxy = process.env.HTTPS_PROXY;
      const previousHttpProxy = process.env.HTTP_PROXY;
      const previousNoProxy = process.env.NO_PROXY;
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
      delete process.env.NO_PROXY;
      cleanups.push(() => {
        if (previousHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = previousHttpsProxy;
        if (previousHttpProxy === undefined) delete process.env.HTTP_PROXY;
        else process.env.HTTP_PROXY = previousHttpProxy;
        if (previousNoProxy === undefined) delete process.env.NO_PROXY;
        else process.env.NO_PROXY = previousNoProxy;
      });

      const client = createRpcClient({ url: `http://127.0.0.1:${targetPort}` });
      const result = await client.request('eth_blockNumber', []);
      expect(result).toBe('proxied');
      expect(proxiedRequests.length).toBeGreaterThan(0);
    });

    it('bypasses the proxy for NO_PROXY hosts', async () => {
      const target = createHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'direct' }));
      });
      const targetPort = await listen(target);
      cleanups.push(() => closeServer(target));

      let proxyHits = 0;
      const proxy = createHttpServer((_req, res) => {
        proxyHits += 1;
        res.writeHead(502);
        res.end();
      });
      const proxyPort = await listen(proxy);
      cleanups.push(() => closeServer(proxy));

      const previousHttpsProxy = process.env.HTTPS_PROXY;
      const previousHttpProxy = process.env.HTTP_PROXY;
      const previousNoProxy = process.env.NO_PROXY;
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
      process.env.NO_PROXY = '127.0.0.1,localhost';
      cleanups.push(() => {
        if (previousHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = previousHttpsProxy;
        if (previousHttpProxy === undefined) delete process.env.HTTP_PROXY;
        else process.env.HTTP_PROXY = previousHttpProxy;
        if (previousNoProxy === undefined) delete process.env.NO_PROXY;
        else process.env.NO_PROXY = previousNoProxy;
      });

      const client = createRpcClient({ url: `http://127.0.0.1:${targetPort}` });
      const result = await client.request('eth_blockNumber', []);
      expect(result).toBe('direct');
      expect(proxyHits).toBe(0);
    });
  });

  describe('custom CA certificates', () => {
    it('succeeds against a self-signed server when caFile is configured', async () => {
      const { key, cert, dir } = generateSelfSignedCert();
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const server = createHttpsServer({ key, cert }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }));
      });
      const port = await listen(server);
      cleanups.push(() => closeServer(server));

      const client = createRpcClient({
        url: `https://127.0.0.1:${port}`,
        caFile: join(dir, 'cert.pem'),
      });
      const result = await client.request('eth_blockNumber', []);
      expect(result).toBe('0x1');
    });

    it('fails against a self-signed server without caFile', async () => {
      const { key, cert, dir } = generateSelfSignedCert();
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const server = createHttpsServer({ key, cert }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }));
      });
      const port = await listen(server);
      cleanups.push(() => closeServer(server));

      const client = createRpcClient({ url: `https://127.0.0.1:${port}` });
      await expect(client.request('eth_blockNumber', [])).rejects.toThrow();
    });
  });

  describe('per-request timeout', () => {
    it('aborts a hanging request after requestTimeoutMs and retries it', async () => {
      let attempts = 0;
      const server = createHttpServer((_req, _res) => {
        attempts += 1;
        // Never respond.
      });
      const port = await listen(server);
      cleanups.push(() => closeServer(server));

      const client = createRpcClient({
        url: `http://127.0.0.1:${port}`,
        requestTimeoutMs: 100,
        maxRetries: 1,
      });

      const started = Date.now();
      await expect(client.request('eth_blockNumber', [])).rejects.toThrow(/timeout/i);
      const elapsed = Date.now() - started;

      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(elapsed).toBeLessThan(5000);
    });
  });
});