// How the AI chat defaults come back after a restart.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
});

async function restart() {
  vi.resetModules();
  return (await import('../stores/settings.svelte')).settingsStore;
}

describe('AI chat defaults at startup', () => {
  beforeEach(() => storage.clear());

  it('start at Level 1 with both toggles off', async () => {
    expect(await restart()).toMatchObject({
      aiDefaultLevel: 1,
      aiAutoInsert: false,
      aiAutoRun: false,
    });
  });

  it('keep what was chosen', async () => {
    const settings = await restart();
    settings.setAiDefaultLevel(3);
    settings.setAiAutoRun(true);
    expect(await restart()).toMatchObject({
      aiDefaultLevel: 3,
      aiAutoInsert: true,
      aiAutoRun: true,
    });
  });

  it('fall back when a stored level or width is not usable', async () => {
    storage.set('dgrid-ai-default-level', '4');
    storage.set('dgrid-ai-chat-width', 'wide');
    expect(await restart()).toMatchObject({ aiDefaultLevel: 1, aiChatWidth: 340 });
  });

  it('never turn auto-run on from a key left behind with auto-insert off', async () => {
    storage.set('dgrid-ai-auto-insert', 'false');
    storage.set('dgrid-ai-auto-run', 'true');
    const settings = await restart();
    expect(settings.aiAutoRun).toBe(false);

    settings.setAiAutoInsert(true);
    expect((await restart()).aiAutoRun).toBe(false);
  });
});
