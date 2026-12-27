/**
 * The small helpers that every drawing uses: make an element, set a text or a class only when it
 * differs, and make a parent's children a list of items in order, updating the ones that are
 * there. They keep what is already drawn, so the person's place, selection and focus stay put.
 */

export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

export function setText(node: Element, text: string): void {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

/**
 * Make a text node say `text`. When the text only grew, what is new is added to the node and
 * the part that was there stays, so a screen reader that follows the log hears what came and not
 * the whole text again.
 */
export function growText(node: Element, text: string): void {
  const first = node.firstChild;
  if (first && first === node.lastChild && first.nodeType === 3) {
    const had = (first as Text).data;
    if (had === text) {
      return;
    }
    if (text.startsWith(had)) {
      (first as Text).appendData(text.slice(had.length));
      return;
    }
  }
  setText(node, text);
}

export function setClass(node: Element, className: string): void {
  if (node.className !== className) {
    node.className = className;
  }
}

/**
 * Make `parent`'s children the items, in order. An item that is already there is
 * updated in place and the others are made. What is no longer in the list is removed.
 */
export function sync<T>(
  parent: Element,
  items: readonly T[],
  key: (item: T) => string,
  make: (item: T) => HTMLElement,
  update: (node: HTMLElement, item: T) => void,
): void {
  const have = new Map<string, HTMLElement>();
  for (const child of Array.from(parent.children)) {
    const k = (child as HTMLElement).dataset.key;
    if (k !== undefined) {
      have.set(k, child as HTMLElement);
    }
  }
  // What is no longer in the list goes first. Left until the end it would stay in the way: each
  // item after it would be moved to get past it, and a moved element loses the focus.
  const wanted = new Set(items.map(key));
  for (const [k, node] of have) {
    if (!wanted.has(k)) {
      node.remove();
      have.delete(k);
    }
  }
  let at: Element | null = parent.firstElementChild;
  for (const item of items) {
    const k = key(item);
    let node = have.get(k);
    if (node) {
      have.delete(k);
    } else {
      node = make(item);
      node.dataset.key = k;
    }
    update(node, item);
    if (node === at) {
      at = at.nextElementSibling;
    } else {
      parent.insertBefore(node, at);
    }
  }
}
