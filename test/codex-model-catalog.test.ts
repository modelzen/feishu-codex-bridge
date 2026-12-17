import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexAppServerBackend } from '../src/agent/codex-appserver/backend';
import * as pool from '../src/agent/codex-appserver/client-pool';

// Simulate only the external app-server RPC. Keep discovery, normalization,
// pagination and caching in the real backend.
function model(id: string) {
  return {
    id, model: id, displayName: id, description: '', isDefault: false, hidden: false,
    upgrade: null, upgradeInfo: null, availabilityNux: null,
    supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }],
    defaultReasoningEffort: 'medium', inputModalities: ['text'], supportsPersonality: false,
    additionalSpeedTiers: [], serviceTiers: [],
  };
}

const next = model('new-model');

beforeEach(() => {
  vi.stubEnv('CODEX_BIN', process.execPath);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('Codex model catalog', () => {
  it.each(['opaque:+/=', ''])('follows opaque cursor %j and preserves unique model metadata', async (cursor) => {
    const first = { ...model('first'), isDefault: true };
    const rpc = vi.spyOn(pool, 'utilityRequest')
      .mockResolvedValueOnce({ data: [first], nextCursor: cursor })
      .mockResolvedValueOnce({
        data: [first, { ...model('hidden'), hidden: true }, next], nextCursor: null,
      });

    const models = await new CodexAppServerBackend().listModels();
    expect(models.map((m) => m.id)).toEqual(['first', 'hidden', 'new-model']);
    expect(models[0]?.isDefault).toBe(true);
    expect(models[1]?.hidden).toBe(true);
    expect(models[2]).toMatchObject({
      displayName: 'new-model', defaultEffort: 'medium', supportedEfforts: ['medium'],
    });
    expect(rpc).toHaveBeenNthCalledWith(2, 'model/list', { limit: 50, cursor });
  });

  it('shares the in-flight cold read between concurrent callers', async () => {
    const rpc = vi.spyOn(pool, 'utilityRequest').mockResolvedValue({ data: [next], nextCursor: null });
    const backend = new CodexAppServerBackend();
    const [first, concurrent] = await Promise.all([backend.listModels(), backend.listModels()]);
    expect(concurrent).toBe(first);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('expires a successful result within a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const rpc = vi.spyOn(pool, 'utilityRequest')
      .mockResolvedValueOnce({ data: [model('old')], nextCursor: null })
      .mockResolvedValue({ data: [next], nextCursor: null });
    const backend = new CodexAppServerBackend();
    const first = await backend.listModels();
    vi.setSystemTime(Date.now() + 59_999);
    expect(await backend.listModels()).toBe(first);
    expect(rpc).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    const [fresh, concurrent] = await Promise.all([backend.listModels(), backend.listModels()]);
    expect(fresh.map((m) => m.id)).toEqual(['new-model']);
    expect(concurrent).toBe(fresh);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it.each([{ data: [] }, { data: [model('  ')] }])('retries after a catalog with no usable IDs (%#)', async ({ data }) => {
    vi.spyOn(pool, 'utilityRequest')
      .mockResolvedValueOnce({ data, nextCursor: null })
      .mockResolvedValue({ data: [model('recovered')], nextCursor: null });
    const backend = new CodexAppServerBackend();
    expect((await backend.listModels()).map((m) => m.id)).toEqual(['gpt-5.5']);
    expect((await backend.listModels()).map((m) => m.id)).toEqual(['recovered']);
  });

  it('drops stale and partial results when a later page fails, then retries', async () => {
    vi.spyOn(pool, 'utilityRequest')
      .mockResolvedValueOnce({ data: [next], nextCursor: null })
      .mockResolvedValueOnce({ data: [model('partial')], nextCursor: 'next' })
      .mockRejectedValueOnce(new Error('account changed'))
      .mockResolvedValue({ data: [model('recovered')], nextCursor: null });
    const backend = new CodexAppServerBackend();
    await backend.listModels();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    expect((await backend.listModels()).map((m) => m.id)).toEqual(['gpt-5.5']);
    expect((await backend.listModels()).map((m) => m.id)).toEqual(['recovered']);
  });

  it.each(['repeated', 'endless'])('bounds %s cursors without publishing a partial catalog', async (kind) => {
    let page = 0;
    vi.spyOn(pool, 'utilityRequest').mockImplementation(async () => {
      page += 1;
      if (page > 50) throw new Error('unbounded requests');
      return { data: [model('partial')], nextCursor: kind === 'repeated' ? 'same' : String(page) };
    });
    const models = await new CodexAppServerBackend().listModels();
    expect(models.map((m) => m.id)).toEqual(['gpt-5.5']);
    expect(page).toBe(kind === 'repeated' ? 2 : 20);
  });
});
