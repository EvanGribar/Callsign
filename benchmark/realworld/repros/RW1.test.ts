// Repro for RW1: the client uploads a large sync request and the server rejects it with 413.
import { it, vi } from 'vitest';
import { fetch } from '#platform/server/fetch';
import { post } from './post';
import { capture, describeError } from './bench-repro-capture';

vi.unmock('#server/post');
vi.mock('#platform/server/fetch', () => ({ fetch: vi.fn() }));

it('repro', async () => {
  vi.mocked(fetch).mockResolvedValue(
    new Response('request entity too large', { status: 413, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
  );
  try {
    await post('https://sync.example.com/sync/sync', { messages: 'x'.repeat(10) });
  } catch (e) {
    capture(describeError(e));
  }
});
