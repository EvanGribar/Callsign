// Repro for RW3: the desktop app starts bank linking; its Origin header is not http(s).
import express from 'express';
import request from 'supertest';
import { it, vi } from 'vitest';
import { capture } from './bench-repro-capture';

vi.mock('#util/middlewares', () => ({
  requestLoggerMiddleware: (_q: unknown, _r: unknown, next: () => void) => next(),
  validateSessionMiddleware: (_q: unknown, _r: unknown, next: () => void) => next(),
}));
vi.mock('./services/gocardless-service', () => ({ goCardlessService: { createRequisition: vi.fn() } }));

const { handlers } = await import('./app-gocardless');

it('repro', async () => {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
  const app = express();
  app.use('/', handlers);
  const res = await request(app).post('/create-web-token').set('Origin', 'app://actual').send({ institutionId: 'SANDBOXFINANCE_SFIN0000' });
  spy.mockRestore();
  capture([...logs, `POST /gocardless/create-web-token -> HTTP ${res.status} ${JSON.stringify(res.body)}`]);
});
