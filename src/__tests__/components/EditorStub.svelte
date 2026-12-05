<script lang="ts">
  // Test double for Editor.svelte: reports a selection set by the test.
  interface Props {
    value?: string;
  }

  let { value = '' }: Props = $props();

  export function getCursorInfo() {
    const sel = (globalThis as { __stubSelection?: { from: number; to: number } })
      .__stubSelection ?? {
      from: 0,
      to: 0,
    };
    return {
      offset: sel.to,
      selectionFrom: sel.from,
      selectionTo: sel.to,
      hasSelection: sel.from !== sel.to,
    };
  }

  export function focus() {}
  export function replaceRange() {}
</script>

<div class="editor-stub">{value}</div>
