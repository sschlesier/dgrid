import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }));

const mockStorage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => mockStorage.get(key) ?? null,
  setItem: (key: string, value: string) => mockStorage.set(key, value),
  removeItem: (key: string) => mockStorage.delete(key),
});

const { default: AiChat } = await import('../../components/AiChat.svelte');
const { settingsStore } = await import('../../stores/settings.svelte');
const { clampChatWidth } = await import('../../lib/aiChat');

function renderChat(availableWidth: number, tabId = 'tab-1') {
  return render(AiChat, {
    tabId,
    availableWidth,
    getContext: () => ({ queryText: '' }),
    onInsert: () => true,
    onClose: vi.fn(),
  });
}

const shownWidth = () => screen.getByTestId('ai-chat').style.width;

async function drag(from: number, to: number) {
  await fireEvent.mouseDown(screen.getByTestId('ai-resize'), { button: 0, clientX: from });
  await fireEvent.mouseMove(window, { clientX: to });
  await fireEvent.mouseUp(window);
}

describe('AI chat width', () => {
  beforeEach(() => {
    cleanup();
    settingsStore.setAiChatWidth(340);
  });

  it.each([
    [340, 1200, 340],
    [100, 1200, 280],
    [2000, 1200, 800],
    [500, 600, 280],
    [500, 0, 500],
  ])('limits %i in %i to %i', (width, available, expected) => {
    expect(clampChatWidth(width, available)).toBe(expected);
  });

  it('follows the left edge and saves the width', async () => {
    renderChat(1200);
    await drag(800, 700);
    expect(shownWidth()).toBe('440px');
    expect(mockStorage.get('dgrid-ai-chat-width')).toBe('440');
  });

  it('stops at both limits', async () => {
    renderChat(1000);
    await drag(800, 0);
    expect(shownWidth()).toBe('600px');
    expect(settingsStore.aiChatWidth).toBe(600);
    await drag(400, 900);
    expect(shownWidth()).toBe('280px');
    expect(settingsStore.aiChatWidth).toBe(280);
  });

  it('ignores a drag with another mouse button', async () => {
    renderChat(1200);
    await fireEvent.mouseDown(screen.getByTestId('ai-resize'), { button: 2, clientX: 800 });
    await fireEvent.mouseMove(window, { clientX: 700 });
    expect(shownWidth()).toBe('340px');
  });

  it('stops following the pointer once released', async () => {
    renderChat(1200);
    await drag(800, 700);
    await fireEvent.mouseMove(window, { clientX: 100 });
    expect(shownWidth()).toBe('440px');
  });

  it('keeps one width for every tab, and after reopening', async () => {
    renderChat(1200);
    await drag(800, 700);
    cleanup();
    renderChat(1200, 'tab-2');
    expect(shownWidth()).toBe('440px');
  });

  it('shows a saved width that does not fit as what fits, without forgetting it', () => {
    settingsStore.setAiChatWidth(900);
    renderChat(1000);
    expect(shownWidth()).toBe('600px');
    expect(settingsStore.aiChatWidth).toBe(900);
  });

  it('reads the saved width at startup', async () => {
    mockStorage.set('dgrid-ai-chat-width', '512');
    vi.resetModules();
    const fresh = await import('../../stores/settings.svelte');
    expect(fresh.settingsStore.aiChatWidth).toBe(512);
  });
});
