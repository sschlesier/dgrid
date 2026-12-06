import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/svelte';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';

const { default: Editor } = await import('../../components/Editor.svelte');

describe('replacing the editor text for an AI insert', () => {
  it('is one change, so a single Undo restores the previous text', () => {
    const { container, component } = render(Editor, { value: 'db.users.find({})' });
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)!;
    expect(view).toBeTruthy();

    component.replaceRange(0, component.getValue().length, 'db.orders.find({})');
    expect(component.getValue()).toBe('db.orders.find({})');

    undo(view);
    expect(component.getValue()).toBe('db.users.find({})');
  });
});
