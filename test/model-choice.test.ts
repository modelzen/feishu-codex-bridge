import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelInfo } from '../src/agent/types';
import { createOrchestrator } from '../src/bot/handle-message';
import { getSession, upsertSession, type SessionRecord } from '../src/bot/session-store';
import { MC } from '../src/card/command-cards';
import { paths } from '../src/config/paths';
import { addProject, updateProject } from '../src/project/registry';

// Exercise the real dispatcher, card builders, project registry and session store.
const io = vi.hoisted(() => ({
  listModels: vi.fn<() => Promise<ModelInfo[]>>(),
  sendManagedCard: vi.fn(async () => ({ messageId: 'card' })),
  updateManagedCard: vi.fn(async (_channel: unknown, _id: string, _card: object) => true),
  send: vi.fn(async () => ({})),
}));
vi.mock('../src/agent', async (original) => ({
  ...await original<object>(), createBackend: (id: string) => ({ id, listModels: io.listModels }),
}));
vi.mock('../src/card/managed', () => io);
vi.mock('../src/core/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), fail: vi.fn() }, withTrace: (_ctx: unknown, fn: () => unknown) => fn(),
}));

const first: ModelInfo = {
  id: 'a', displayName: 'A', description: '', isDefault: true, hidden: false,
  supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
};
const second: ModelInfo = { ...first, id: 'b', displayName: 'B', isDefault: false, supportedEfforts: ['low', 'medium'] };
const record: SessionRecord = {
  threadId: 'chat', chatId: 'chat', sessionId: 'host', backend: 'codex-appserver', cwd: '/test',
  model: 'a', effort: 'high', createdAt: 1, updatedAt: 1, summary: '',
};
let dir: string;
let bot: ReturnType<typeof createOrchestrator>;
beforeEach(async () => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'model-choice-'));
  vi.spyOn(paths, 'sessionsFile', 'get').mockReturnValue(join(dir, 'sessions.json'));
  vi.spyOn(paths, 'projectsFile', 'get').mockReturnValue(join(dir, 'projects.json'));
  await addProject({ name: 'test', chatId: 'chat', cwd: '/test', kind: 'single', blank: false, createdAt: 1 });
  io.listModels.mockResolvedValue([first, second, { ...second, id: 'hidden', hidden: true }]);
  bot = createOrchestrator({ send: io.send } as never, {
    accounts: { app: { id: 'app', secret: 'test', tenant: 'feishu' } },
  }, '/test');
});
afterEach(async () => {
  vi.useRealTimers();
  await bot?.shutdown();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function open(session: SessionRecord | null = record) {
  if (session) await upsertSession(session);
  await bot.onMessage({
    messageId: 'request', chatId: 'chat', chatType: 'group', content: '/model', senderId: 'user',
    senderName: 'User', mentionedBot: true, createTime: Date.now(), rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false,
  });
  await vi.waitFor(() => expect(io.send.mock.calls.length + io.sendManagedCard.mock.calls.length).toBe(1));
}

function click(a: string, option: string, chatId = 'chat', openId = 'user') {
  return bot.dispatcher.handle({
    messageId: 'card', chatId, operator: { openId }, action: { tag: 'select_static', value: { a }, option },
  });
}

async function choose(a: string, option: string) {
  io.updateManagedCard.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  await click(a, option);
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  await vi.waitFor(() => expect(io.updateManagedCard).toHaveBeenCalled());
  return JSON.stringify(io.updateManagedCard.mock.calls[0]![2]);
}

describe('/model actions', () => {
  it('asks for a first message instead of offering unsavable choices', async () => {
    await open(null);
    expect(io.sendManagedCard).not.toHaveBeenCalled();
    expect(JSON.stringify(io.send.mock.calls)).toContain('普通消息');
  });

  it.each([[MC.model, 'b'], [MC.effort, 'low']])('rejects %s after same-backend /resume', async (action, option) => {
    await open();
    const replacement = { ...record, sessionId: 'new-host' };
    await upsertSession(replacement);
    const card = await choose(action, option);
    expect(await getSession('chat')).toEqual(replacement);
    expect(card).toContain('⚠️');
  });

  it('never confirms a write when the session disappeared after the card was posted', async () => {
    await open();
    unlinkSync(join(dir, 'sessions.json'));
    expect(await choose(MC.model, 'b')).toContain('⚠️');
    expect(await getSession('chat')).toBeUndefined();
  });

  it('rejects a stale binding even after /resume goes A → B → A', async () => {
    await open();
    await upsertSession({ ...record, sessionId: 'other', createdAt: 2 });
    const restored = { ...record, createdAt: 3 };
    await upsertSession(restored);
    expect(await choose(MC.model, 'b')).toContain('⚠️');
    expect(await getSession('chat')).toEqual(restored);
  });

  it('requires a model selection when a resumed session has no recorded model', async () => {
    io.listModels.mockResolvedValue([first]);
    await open({ ...record, model: undefined });
    const card = JSON.stringify(io.sendManagedCard.mock.calls);
    expect(card).toContain(MC.model);
    expect(card).not.toContain(MC.effort);
    expect(await choose(MC.model, 'a')).toContain('✅');
    expect(await getSession('chat')).toMatchObject({ model: 'a' });
  });

  it.each([[MC.model, 'hidden'], [MC.model, 'invented'], [MC.effort, 'max']])(
    'rejects a choice not offered on the card: %s %s', async (action, option) => {
      await open();
      expect(await choose(action, option)).toContain('⚠️');
      expect(await getSession('chat')).toEqual(record);
    },
  );

  it('rechecks model visibility and effort support at click time', async () => {
    await open();
    io.listModels.mockResolvedValue([{ ...first, supportedEfforts: ['medium'] }, { ...second, hidden: true }]);
    expect(await choose(MC.model, 'b')).toContain('⚠️');
    expect(await choose(MC.effort, 'low')).toContain('⚠️');
    expect(await getSession('chat')).toEqual(record);
  });

  it('does not accept a new model that was not on this card', async () => {
    await open();
    io.listModels.mockResolvedValue([first, second, { ...second, id: 'new' }]);
    expect(await choose(MC.model, 'new')).toContain('⚠️');
    expect(await getSession('chat')).toEqual(record);
  });

  it('does not write an invalid default effort from an incomplete catalog', async () => {
    await open();
    io.listModels.mockResolvedValue([first, { ...second, supportedEfforts: ['low'] }]);
    expect(await choose(MC.model, 'b')).toContain('✅');
    expect(await getSession('chat')).toMatchObject({ model: 'b', effort: 'low' });
  });

  it('does not carry a stored effort onto a model without supported efforts', async () => {
    io.listModels.mockResolvedValue([first, { ...second, supportedEfforts: [] }]);
    await open();
    expect(await choose(MC.model, 'b')).toContain('⚠️');
    expect(await getSession('chat')).toEqual(record);
  });

  it('does not invent an effort for a model without supported efforts', async () => {
    io.listModels.mockResolvedValue([first, { ...second, supportedEfforts: [] }]);
    await open({ ...record, effort: undefined });
    expect(await choose(MC.model, 'b')).toContain('✅');
    const saved = await getSession('chat');
    expect(saved?.model).toBe('b');
    expect(saved?.effort).toBeUndefined();
  });

  it('does not promise next-turn effort changes for a live Claude thread', async () => {
    await open({ ...record, backend: 'claude-agent' });
    expect(JSON.stringify(io.sendManagedCard.mock.calls)).not.toContain('下一轮生效');
    const card = await choose(MC.effort, 'low');
    expect(card).toContain('✅');
    expect(card).not.toContain('下一轮生效');
    expect((await getSession('chat'))?.effort).toBe('low');
  });

  it('does not expose a hidden current model when the catalog has no visible choices', async () => {
    io.listModels.mockResolvedValue([{ ...first, id: 'hidden', hidden: true }]);
    await open({ ...record, model: 'hidden' });
    const card = JSON.stringify(io.sendManagedCard.mock.calls);
    expect(card).not.toContain('hidden');
    expect(card).toContain('/model');
  });

  it('rejects effort from an older card after the model changed', async () => {
    await open();
    const changed = { ...record, model: 'b', effort: 'medium' as const };
    await upsertSession(changed);
    expect(await choose(MC.effort, 'low')).toContain('⚠️');
    expect(await getSession('chat')).toEqual(changed);
  });

  it.each([{ allowedUsers: ['other'] }, { guestMode: 'qa' as const }, { createdAt: 2 }, { cwd: '/new' }])(
    'rechecks project binding and access: %j', async (patch) => {
      await open();
      await updateProject('test', patch);
      expect(await choose(MC.model, 'b')).toContain('⚠️');
      expect(await getSession('chat')).toEqual(record);
    },
  );

  it('ignores clicks from another chat or user', async () => {
    await open();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await click(MC.model, 'b', 'other');
    await click(MC.model, 'b', 'chat', 'other');
    expect(vi.getTimerCount()).toBe(0);
    expect(await getSession('chat')).toEqual(record);
  });

  it('uses the new model default for unsupported effort and accepts a subsequent valid effort', async () => {
    await open();
    expect(await choose(MC.model, 'b')).toContain('✅');
    expect(await getSession('chat')).toMatchObject({ model: 'b', effort: 'medium' });
    expect(await choose(MC.effort, 'low')).toContain('✅');
    expect(await getSession('chat')).toMatchObject({ model: 'b', effort: 'low' });
  });
});
