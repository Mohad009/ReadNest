// The text index of an EPUB resource (DES-0003, Data: ranges; R-0009/F4): its text is the `textContent` of the body, which counts a
// CDATA section as text, so the index must too, or a highlight made after one lands on other words than the ones selected. The
// frame's DOM is a browser's; here a stand-in tree walker shows which node types the index asks for.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexText } from '../src/features/annotations/dom-text.ts';

const TEXT_NODE = 3;
const CDATA_NODE = 4;

type FakeNode = { nodeType: number; data: string };

/** A root whose document hands out only the nodes whose type the `whatToShow` mask (1 << (nodeType - 1)) asks for. */
function rootOf(nodes: FakeNode[]) {
  return {
    ownerDocument: {
      createTreeWalker(_root: unknown, show: number) {
        let at = 0;
        return {
          nextNode() {
            while (at < nodes.length) {
              const node = nodes[at++];
              if (show & (1 << (node.nodeType - 1))) return node;
            }
            return null;
          },
        };
      },
    },
  };
}

test('R-0009/F4: the index counts a CDATA section as text, as textContent does, so the offsets after it are the selection\'s', () => {
  (globalThis as { NodeFilter?: unknown }).NodeFilter = { SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8 };
  const nodes: FakeNode[] = [
    { nodeType: TEXT_NODE, data: 'one ' },
    { nodeType: CDATA_NODE, data: 'two ' },
    { nodeType: TEXT_NODE, data: 'three' },
  ];
  const index = indexText(rootOf(nodes) as never);
  assert.equal(index.text, 'one two three', 'the same text as the body\'s textContent');
  assert.deepEqual(index.starts, [0, 4, 8]);
  assert.equal(index.nodes.length, 3);
});
