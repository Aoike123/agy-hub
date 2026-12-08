export interface ReconcileItem {
  key: string;
  sig: string;
  html: string;
}

const sigStore = new WeakMap<Element, string>();
const treeSigStore = new WeakMap<Element, string>();

export function patchRegion(el: HTMLElement | null, html: string, sig: string): boolean {
  if (!el) return false;
  if (sigStore.get(el) === sig) return false;
  treeSigStore.delete(el);
  el.innerHTML = html;
  sigStore.set(el, sig);
  return true;
}

export function patchTree(container: HTMLElement | null, html: string, sig: string): boolean {
  if (!container) return false;
  if (treeSigStore.get(container) === sig) return false;
  sigStore.delete(container);
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    container.innerHTML = html;
    treeSigStore.set(container, sig);
    return true;
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  const fresh = tpl.content.firstElementChild;
  const current = container.firstElementChild;
  if (fresh && current && container.children.length === 1 && current.nodeName === fresh.nodeName) {
    patchNode(current, fresh);
  } else {
    container.innerHTML = html;
  }
  treeSigStore.set(container, sig);
  return true;
}

function keyedAttributeFor(el: Element): string {
  if (el.classList.contains('worked-body') || el.classList.contains('work-tool-group-list')) return 'data-item-key';
  if (el.classList.contains('work-sub-body')) return 'data-seg-key';
  if (el.classList.contains('session-list')) return 'data-session-key';
  if (
    el.classList.contains('conv-groups')
    || el.classList.contains('project-groups')
    || el.classList.contains('project-group-body')
  ) {
    return 'data-testid';
  }
  return '';
}

// Apply only the changed suffix so a selection in the streamed prefix stays attached.
export function patchNode(current: Node, fresh: Node): Node {
  if (current instanceof Element && fresh instanceof Element) {
    const curSegSig = current.getAttribute('data-seg-sig');
    if (curSegSig && current.tagName === fresh.tagName && curSegSig === fresh.getAttribute('data-seg-sig')) {
      return current;
    }
  }
  const skipEqualCheck = current instanceof Element && (
    keyedAttributeFor(current) !== ''
    || current.classList.contains('worked-block')
    || current.classList.contains('reasoning-block')
  );
  if (!skipEqualCheck && current.isEqualNode(fresh)) return current;
  if (current.nodeName !== fresh.nodeName || current.nodeType !== fresh.nodeType) {
    current.parentNode!.replaceChild(fresh, current);
    return fresh;
  }
  if (current instanceof Text && fresh instanceof Text) {
    let start = 0;
    while (start < current.length && current.data[start] === fresh.data[start]) start++;
    current.replaceData(start, current.length - start, fresh.data.slice(start));
    return current;
  }
  if (!(current instanceof Element) || !(fresh instanceof Element)) return current;

  // A native summary toggle can precede its queued toggle event by one render.
  const pendingToggle = current instanceof HTMLDetailsElement && current.open !== current.hasAttribute('data-rendered-open');
  for (const name of new Set([...current.getAttributeNames(), ...fresh.getAttributeNames()])) {
    if (pendingToggle && (name === 'open' || name === 'data-rendered-open')) continue;
    const value = fresh.getAttribute(name);
    if (value === null) current.removeAttribute(name);
    else if (value !== current.getAttribute(name)) current.setAttribute(name, value);
  }

  const keyedAttr = keyedAttributeFor(current);
  if (keyedAttr) {
    const wanted: Array<{ key: string; el: Element }> = [];
    for (const el of Array.from(fresh.children)) {
      const key = el.getAttribute(keyedAttr);
      if (!key) {
        wanted.length = 0;
        break;
      }
      wanted.push({ key, el });
    }
    if (wanted.length === fresh.children.length) {
      reconcileKeyed(current, keyedAttr, wanted, (old, item) => {
        if (!old) return item.el;
        const oldSig = old.getAttribute('data-seg-sig');
        if (oldSig && old.tagName === item.el.tagName && oldSig === item.el.getAttribute('data-seg-sig')) {
          return old;
        }
        return patchNode(old, item.el) as Element;
      });
      return current;
    }
  }

  const children = Array.from(fresh.childNodes);
  children.forEach((child, i) => {
    const old = current.childNodes[i];
    if (old) patchNode(old, child);
    else current.appendChild(child);
  });
  while (current.childNodes.length > children.length) current.lastChild!.remove();
  return current;
}

function reconcileKeyed<T extends { key: string }>(
  parent: Element,
  attribute: string,
  items: T[],
  update: (existing: Element | undefined, item: T) => Element
): void {
  const desired = new Set(items.map(item => item.key));
  const byKey = new Map<string, Element>();
  for (const child of Array.from(parent.children)) {
    const key = child.getAttribute(attribute);
    if (key && desired.has(key)) byKey.set(key, child);
    else child.remove();
  }
  items.forEach((item, i) => {
    const el = update(byKey.get(item.key), item);
    if (el !== parent.children[i]) parent.insertBefore(el, parent.children[i] ?? null);
  });
}

export function reconcileChildren(container: HTMLElement | null, items: ReconcileItem[]): void {
  if (!container) return;
  sigStore.delete(container);
  treeSigStore.delete(container);
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    container.innerHTML = items.map((item) => item.html).join('\n');
    return;
  }

  reconcileKeyed(container, 'data-chunk-key', items, (existing, item) => {
    if (existing && sigStore.get(existing) === item.sig) return existing;
    const tpl = document.createElement('template');
    tpl.innerHTML = item.html.trim();
    const fresh = tpl.content.firstElementChild!;
    fresh.setAttribute('data-chunk-key', item.key);
    const el = existing ? patchNode(existing, fresh) as Element : fresh;
    sigStore.set(el, item.sig);
    return el;
  });
}
