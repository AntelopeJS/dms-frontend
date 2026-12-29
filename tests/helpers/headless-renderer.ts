import { createRenderer } from "vue";

export interface HeadlessNode {
  parent: HeadlessNode | null;
  children: HeadlessNode[];
}

/** A Vue renderer without a DOM, for mounting apps in tests. */
export function headlessRenderer() {
  const node = (): HeadlessNode => ({ parent: null, children: [] });
  return createRenderer<HeadlessNode, HeadlessNode>({
    createElement: node,
    createText: node,
    createComment: node,
    setText() {},
    setElementText() {},
    patchProp() {},
    parentNode: (child) => child.parent,
    nextSibling: () => null,
    insert(child, parent) {
      child.parent = parent;
      parent.children.push(child);
    },
    remove(child) {
      if (!child.parent) return;
      child.parent.children = child.parent.children.filter(
        (other) => other !== child,
      );
    },
  });
}
