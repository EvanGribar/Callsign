// Repro for RW4: the server no longer knows the client's session token.
import { it, vi } from 'vitest';
import { fetch } from '#platform/server/fetch';
import { post } from './post';
import { capture, describeError } from './bench-repro-capture';

vi.unmock('#server/post');
vi.mock('#platform/server/fetch', () => ({ fetch: vi.fn() }));

it('repro', async () => {
  vi.mocked(fetch).mockResolvedValue(
    new Response(JSON.stringify({ status: 'error', reason: 'unauthorized', details: 'token-not-found' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  try {
    await post('https://sync.example.com/sync/list-user-files', {});
  } catch (e) {
    capture(describeError(e));
  }
});
