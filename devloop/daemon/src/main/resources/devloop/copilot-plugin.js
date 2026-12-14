// The dev loop's Annotations panel for Vaadin Copilot: notes on the running UI
// for Claude. One panel holds the list (all views) and the composer. An
// annotation is a text about any number of components, a point in a layout, or
// nothing in particular; "Run" hands one to Claude, "Run all" every pending one.
//
// Served by the dev-loop daemon (ClaudePanel.java, store in UiAnnotations.java)
// through the app, which adds it to the page only when the daemon launched it.
// A hand-over is a journal event with annotation ids and no text; Claude reads
// the annotations themselves with `vdx annotations` (review-dev-changes skill).
//
// Copilot's plugin API is addPanel() and nothing else, so selection is read
// the way Copilot persists it (sessionStorage) and through its event bus.

const base = new URL('.', import.meta.url).href;
const TAG = 'devloop-annotations-panel';
const OPEN = ['pending', 'sent', 'working'];

const copilot = () => window.Vaadin?.copilot;
const tree = () => copilot()?.tree;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const px = (n) => `${Math.round(n)} px`;
const size = (r) => `${Math.round(r.width)} x ${Math.round(r.height)}`;

async function post(path, body) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

// ---- Copilot's component tree ----------------------------------------------

/** What is stored about a component: enough to find it again and to describe it. */
function describe(node) {
  const target = { name: node.nameAndIdentifier || node.name, treePath: node.path };
  if (node.isFlowComponent && node.node?.nodeId >= 0) {
    target.uiId = node.node.uiId;
    target.nodeId = node.node.nodeId;
  }
  if (node.element instanceof Element) {
    const r = node.element.getBoundingClientRect();
    Object.assign(target, {
      tag: node.element.localName,
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
  }
  return target;
}

function resolve(target) {
  try {
    return tree()?.findByTreePath(target.treePath);
  } catch (e) {
    return undefined;
  }
}

function rectOf(target) {
  const element = resolve(target)?.element;
  if (!(element instanceof Element) || !element.isConnected) {
    return undefined;
  }
  const r = element.getBoundingClientRect();
  return r.width || r.height ? r : undefined;
}

/** Copilot's current selection, as it persists it for this view. */
function copilotSelection() {
  try {
    const selection = JSON.parse(sessionStorage.getItem('copilot-conf') || '{}').selection;
    if (!selection || selection.location !== window.location.pathname) {
      return [];
    }
    return (selection.current || [])
      .map((ref) => tree()?.findNodeByUuid(ref.nodeUuid) ?? tree()?.findByTreePath(ref.treePath))
      .filter(Boolean)
      .map(describe);
  } catch (e) {
    return [];
  }
}

function uiId() {
  return (tree()?.allNodesFlat ?? []).find((n) => n.isFlowComponent && n.node?.uiId >= 0)?.node.uiId;
}

const CONTAINERS =
  /layout|scroller|card|details|tabsheet|accordion-panel|dialog|^div$|^section$|^main$|^form$|^article$|^aside$|^header$|^footer$|^nav$/;

/**
 * A point, in words: the layout it is in, where it falls among the layout's
 * children, and pixel distances to the nearest child and to the layout's edges.
 * Every pixel is inside some layout, so there is always an anchor.
 */
function describePoint(x, y) {
  const boxes = [];
  for (const n of tree()?.allNodesFlat ?? []) {
    if (n.element instanceof Element && n.element.isConnected) {
      const r = n.element.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        boxes.push({ n, r });
      }
    }
  }
  const hit = boxes
    .filter((b) => x >= b.r.left && x <= b.r.right && y >= b.r.top && y <= b.r.bottom)
    .sort((a, b) => b.n.depth - a.n.depth || a.r.width * a.r.height - b.r.width * b.r.height);
  if (!hit.length) {
    return null;
  }
  // The layout is the innermost thing here that lays out children. On top of
  // a component that doesn't (a button, a grid), the point is also "on" that.
  const box = hit.find((b) => CONTAINERS.test(b.n.element.localName)) ?? hit[hit.length - 1];
  let on = hit.find((b) => b.n.parent === box.n);
  if (on === box || !on) {
    on = null;
  }
  const c = box.r;
  const name = box.n.name;
  const label = (b) => b.n.nameAndIdentifier || b.n.name;
  const kids = (box.n.children ?? []).map((k) => boxes.find((b) => b.n === k)).filter(Boolean);
  const style = getComputedStyle(box.n.element);
  const row = style.display.includes('flex') && style.flexDirection.startsWith('row');
  const middle = (b) => (row ? b.r.left + b.r.width / 2 : b.r.top + b.r.height / 2);
  const index = kids.filter((k) => middle(k) < (row ? x : y)).length;
  const after = kids[index - 1];
  const before = kids[index];

  const lines = [];
  const refs = [box.n];
  if (on) {
    lines.push(
      `on ${label(on)}: ${px(x - on.r.left)} from its left edge, ${px(y - on.r.top)} from its top (it is ${size(on.r)})`,
    );
    refs.push(on.n);
  }
  let place = `in ${label(box)}`;
  if (!kids.length) {
    place += ', which is empty';
  } else if (after && before) {
    place += `, between ${label(after)} and ${label(before)}`;
  } else if (after) {
    place += `, after ${label(after)} (the last child)`;
  } else {
    place += `, before ${label(before)} (the first child)`;
  }
  lines.push(place);

  let near = null;
  for (const k of kids) {
    if (on && k.n === on.n) {
      continue;
    }
    const dx = x < k.r.left ? k.r.left - x : x > k.r.right ? x - k.r.right : 0;
    const dy = y < k.r.top ? k.r.top - y : y > k.r.bottom ? y - k.r.bottom : 0;
    const d = Math.hypot(dx, dy);
    if (!near || d < near.d) {
      near = { k, dx, dy, d };
    }
  }
  let guides = [];
  if (near && near.d > 0) {
    const r = near.k.r;
    const parts = [];
    if (near.dy) {
      parts.push(`${px(near.dy)} ${y > r.bottom ? 'below' : 'above'} ${label(near.k)}`);
      guides.push({ x1: x, y1: y > r.bottom ? r.bottom : r.top, x2: x, y2: y, text: px(near.dy) });
    }
    if (near.dx) {
      parts.push(`${px(near.dx)} ${x > r.right ? 'right of' : 'left of'} ${parts.length ? 'it' : label(near.k)}`);
      guides.push({ x1: x > r.right ? r.right : r.left, y1: y, x2: x, y2: y, text: px(near.dx) });
    } else {
      parts.push(`${px(x - r.left)} from its left edge`);
    }
    lines.push(parts.join(', '));
    refs.push(near.k.n);
  }
  lines.push(
    `${px(x - c.left)} from the left edge and ${px(c.right - x)} from the right edge of ${name}; ` +
      `${px(y - c.top)} from its top, ${px(c.bottom - y)} from its bottom`,
  );
  lines.push(`${name} is ${size(c)}, ${row ? 'horizontal' : 'vertical'}`);
  if (!guides.some((g) => g.y1 === g.y2)) {
    guides.push({ x1: c.left, y1: y, x2: x, y2: y, text: px(x - c.left) });
  }
  [after, before].forEach((b) => b && refs.push(b.n));
  return {
    fx: (x - c.left) / c.width,
    fy: (y - c.top) / c.height,
    short: `Point in ${name}`,
    container: describe(box.n),
    lines,
    refs: [...new Set(refs)].map(describe),
    guides,
  };
}

function pointPosition(point) {
  const r = rectOf(point.container);
  return r ? { x: r.left + point.fx * r.width, y: r.top + point.fy * r.height } : undefined;
}

// ---- What is drawn on the page ---------------------------------------------

const STYLE = `
  ${TAG} { display: flex; flex-direction: column; box-sizing: border-box; width: 22rem; max-width: 100%; height: min(32rem, calc(100vh - 11rem));
    font-size: 0.8125rem; line-height: 1.125rem; --dla-blue: #3266e4; --dla-green: #0a8f3c;
    --dla-line: color-mix(in srgb, currentColor 16%, transparent); --dla-soft: color-mix(in srgb, currentColor 6%, transparent);
    --dla-dim: color-mix(in srgb, currentColor 62%, transparent); }
  ${TAG} [hidden] { display: none !important; }
  ${TAG} .dla-bar { display: flex; align-items: center; gap: 0.5rem; padding: 0 0.75rem 0.5rem; }
  ${TAG} .dla-seg { display: inline-flex; padding: 2px; border-radius: 8px; background: var(--dla-soft); }
  ${TAG} .dla-seg button { all: unset; cursor: pointer; padding: 1px 8px; border-radius: 6px; font-size: 0.75rem; color: var(--dla-dim); }
  ${TAG} .dla-seg button[aria-pressed="true"] { background: color-mix(in srgb, currentColor 12%, transparent); color: inherit; font-weight: 600; }
  ${TAG} .dla-list { display: flex; flex-direction: column; gap: 0.375rem; padding: 0 0.75rem 0.5rem; overflow: auto; flex: 1; min-height: 0; }
  ${TAG} .dla-sh { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--dla-dim); margin-top: 0.375rem; }
  ${TAG} .dla-c { display: flex; flex-direction: column; gap: 0.25rem; padding: 0.5rem 0.625rem; border: 1px solid var(--dla-line); border-radius: 10px; }
  ${TAG} .dla-c.other { cursor: pointer; }
  ${TAG} .dla-c.working { border-color: var(--dla-blue); }
  ${TAG} .dla-c.closed { opacity: 0.75; }
  ${TAG} .dla-c.new { border-color: var(--dla-blue); background: color-mix(in srgb, var(--dla-blue) 7%, transparent); gap: 0.5rem; }
  ${TAG} .dla-ct { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; }
  ${TAG} .dla-n { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; box-sizing: border-box; padding: 0 4px;
    border-radius: 9px; background: var(--dla-blue); color: #fff; font-size: 0.6875rem; font-weight: 700; }
  ${TAG} .closed .dla-n { background: var(--dla-green); }
  ${TAG} .skipped .dla-n { background: #b4690e; }
  ${TAG} .dla-chip { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 0 7px; border-radius: 9px; background: var(--dla-soft);
    font-size: 0.75rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  ${TAG} .dla-chip.b { background: color-mix(in srgb, var(--dla-blue) 16%, transparent); }
  ${TAG} .dla-chip button { all: unset; cursor: pointer; opacity: 0.6; font-size: 0.875rem; line-height: 1; }
  ${TAG} .dla-chip button:hover { opacity: 1; }
  ${TAG} .dla-text { white-space: pre-wrap; overflow-wrap: anywhere; }
  ${TAG} .dla-st { display: flex; align-items: center; gap: 0.375rem; font-size: 0.75rem; color: var(--dla-dim); min-height: 1.25rem; }
  ${TAG} .dla-st .dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  ${TAG} .working .dla-st { color: var(--dla-blue); }
  ${TAG} .closed .dla-st { color: var(--dla-green); }
  ${TAG} .skipped .dla-st { color: #b4690e; }
  ${TAG} .dla-sp { flex: 1; }
  ${TAG} .dla-b { all: unset; cursor: pointer; padding: 0 7px; border-radius: 6px; border: 1px solid var(--dla-line); font-size: 0.75rem; color: inherit; white-space: nowrap; }
  ${TAG} .dla-b:hover { background: var(--dla-soft); }
  ${TAG} .dla-b.plain { border-color: transparent; color: var(--dla-dim); }
  ${TAG} .dla-ta { box-sizing: border-box; width: 100%; min-height: 4.25rem; resize: vertical; padding: 0.375rem 0.5rem; border: 1px solid var(--dla-line);
    border-radius: 8px; background: transparent; color: inherit; font: inherit; }
  ${TAG} .dla-ta:focus { outline: 2px solid var(--dla-blue); outline-offset: -1px; }
  ${TAG} .dla-hint { font-size: 0.6875rem; line-height: 1rem; color: var(--dla-dim); }
  ${TAG} .dla-hint kbd { font: inherit; padding: 0 4px; border: 1px solid var(--dla-line); border-radius: 4px; }
  ${TAG} .dla-lnk { all: unset; cursor: pointer; color: var(--dla-blue); text-decoration: underline; }
  ${TAG} .dla-anc { font-size: 0.6875rem; line-height: 1rem; padding: 0.25rem 0.5rem; border-left: 2px solid var(--dla-blue); color: var(--dla-dim); white-space: pre-wrap; }
  ${TAG} .dla-row { display: flex; gap: 0.5rem; align-items: center; }
  ${TAG} .dla-foot { display: flex; gap: 0.5rem; padding: 0.5rem 0.75rem 0.75rem; border-top: 1px solid var(--dla-line); }
  ${TAG} .dla-foot vaadin-button { flex: 1; }
  ${TAG} .dla-empty { padding: 0.75rem 0; color: var(--dla-dim); }
  ${TAG} .dla-msg { padding: 0 0.75rem 0.5rem; font-size: 0.75rem; color: var(--dla-dim); }
`;

const LAYER_STYLE = `
  .dla-layer { position: fixed; inset: 0; pointer-events: none; z-index: 150; font: 600 11px/18px system-ui, sans-serif; }
  .dla-pin { position: absolute; min-width: 18px; height: 18px; box-sizing: border-box; padding: 0 4px; margin: -9px 0 0 -9px; border-radius: 9px;
    background: #3266e4; color: #fff; text-align: center; box-shadow: 0 0 0 2px #fff, 0 1px 4px rgba(0,0,0,.4); }
  .dla-pin.drag { pointer-events: auto; cursor: grab; }
  .dla-box { position: absolute; box-sizing: border-box; border: 2px solid #3266e4; border-radius: 3px; background: rgba(50,102,228,.08); }
  .dla-box span { position: absolute; left: -2px; bottom: 100%; padding: 0 5px; background: #3266e4; color: #fff; white-space: nowrap; border-radius: 3px 3px 0 0; }
  .dla-box.dash { border-style: dashed; background: none; }
  .dla-g { position: absolute; background: #e5484d; }
  .dla-gl { position: absolute; padding: 0 4px; border-radius: 3px; background: #e5484d; color: #fff; white-space: nowrap; }
  .dla-capture { position: fixed; inset: 0; z-index: 151; pointer-events: auto; cursor: crosshair; font: 600 12px/20px system-ui, sans-serif; }
  .dla-capture span { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); padding: 2px 10px; border-radius: 12px; background: #14171c; color: #fff; }
`;

// Copilot's own overlays sit in the browser's top layer (copilot-main is a
// popover), above any z-index on the page. So these go inside it: above its
// component selector, below its panels.
function host() {
  const root = document.querySelector('copilot-main')?.shadowRoot ?? document.body;
  if (!root.querySelector('#devloop-annotations-style')) {
    const style = document.createElement('style');
    style.id = 'devloop-annotations-style';
    style.textContent = LAYER_STYLE;
    root.append(style);
  }
  return root;
}

function layer() {
  const root = host();
  let el = root.querySelector('#devloop-annotations-layer');
  if (!el) {
    el = document.createElement('div');
    el.id = 'devloop-annotations-layer';
    el.className = 'dla-layer';
    root.append(el);
  }
  return el;
}

// ---- The panel ---------------------------------------------------------------

let composeWhenOpened = false;

class DevLoopAnnotationsPanel extends HTMLElement {
  items = [];
  raw = '';
  filter = 'all';
  composing = false;
  editing = null;
  targets = [];
  detached = [];
  point = null;
  hovered = null;
  shift = false;
  message = '';

  connectedCallback() {
    this.innerHTML = `
      <style>${STYLE}</style>
      <div class="dla-bar">
        <span class="dla-seg">
          <button data-filter="all" aria-pressed="true">All views</button>
          <button data-filter="view" aria-pressed="false">This view</button>
        </span>
        <span class="dla-sp"></span>
        <button class="dla-b plain" data-act="clear-done" hidden>Clear done</button>
      </div>
      <div class="dla-list">
        <div class="dla-c new" data-composer hidden>
          <div class="dla-st" data-title style="color:var(--dla-blue);font-weight:600"></div>
          <div class="dla-ct" data-chips></div>
          <div class="dla-anc" data-anchor hidden></div>
          <textarea class="dla-ta" placeholder="What should change?"></textarea>
          <div class="dla-hint" data-hint></div>
          <div class="dla-row">
            <button class="dla-b" data-act="save" title="Enter"></button>
            <button class="dla-b" data-act="save-run" title="Ctrl+Enter">Add and run</button>
            <span class="dla-sp"></span>
            <button class="dla-b plain" data-act="cancel" title="Esc">Close</button>
          </div>
        </div>
        <div data-items style="display:contents"></div>
      </div>
      <div class="dla-msg" data-msg hidden></div>
      <div class="dla-foot">
        <vaadin-button data-act="compose">+ Add comment</vaadin-button>
        <vaadin-button data-act="run-all" theme="primary"></vaadin-button>
      </div>`;
    this.textarea = this.querySelector('textarea');
    this.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('mouseover', (e) => this.onHover(e));
    this.addEventListener('mouseleave', () => this.setHovered(null));
    this.textarea.addEventListener('keydown', (e) => this.onKey(e));

    this.onSelection = () => this.selectionChanged();
    this.onPointer = (e) => (this.shift = e.shiftKey);
    this.onMove = () => this.draw();
    copilot()?.eventbus?.on('selection-changed', this.onSelection);
    copilot()?.eventbus?.on('copilot-tree-created', this.onMove);
    window.addEventListener('mousedown', this.onPointer, true);
    window.addEventListener('scroll', this.onMove, true);
    window.addEventListener('resize', this.onMove);

    this.path = window.location.pathname;
    this.refresh();
    this.timer = setInterval(() => this.tick(), 1500);
    if (composeWhenOpened) {
      composeWhenOpened = false;
      this.compose();
    }
  }

  disconnectedCallback() {
    clearInterval(this.timer);
    copilot()?.eventbus?.off?.('selection-changed', this.onSelection);
    copilot()?.eventbus?.off?.('copilot-tree-created', this.onMove);
    window.removeEventListener('mousedown', this.onPointer, true);
    window.removeEventListener('scroll', this.onMove, true);
    window.removeEventListener('resize', this.onMove);
    this.stopComposing();
    layer().replaceChildren();
  }

  // Copilot awaits this on every panel before it shows the panel's dialog
  // (Copilot's own panels inherit it from their base class).
  requestLayoutUpdate() {
    return Promise.resolve();
  }

  get shown() {
    return this.isConnected && this.getClientRects().length > 0;
  }

  tick() {
    if (!this.shown) {
      // Closed without being removed from the page.
      this.stopComposing();
      layer().replaceChildren();
      return;
    }
    if (this.path !== window.location.pathname) {
      this.path = window.location.pathname;
      this.renderItems();
    }
    this.refresh();
    this.draw();
  }

  async refresh() {
    try {
      const raw = await (await fetch(base + 'annotations')).text();
      this.say(this.message === 'offline' ? '' : this.message);
      if (raw !== this.raw) {
        this.raw = raw;
        this.items = JSON.parse(raw).items;
        this.renderItems();
        this.draw();
      }
    } catch (e) {
      this.say('offline');
    }
    this.renderFooter();
  }

  say(message) {
    this.message = message;
    const el = this.querySelector('[data-msg]');
    el.hidden = !message;
    el.textContent = message === 'offline' ? 'The dev-loop daemon is not reachable.' : message;
  }

  // ---- list ----

  renderItems() {
    const here = window.location.pathname;
    const shown = this.items.filter((a) => a.id !== this.editing && (this.filter === 'all' || a.view === here));
    const general = (a) => !a.targets?.length && !a.point;
    const sections = new Map();
    const add = (key, title, a) => {
      if (!sections.has(key)) {
        sections.set(key, { title, items: [] });
      }
      sections.get(key).items.push(a);
    };
    const title = (a) => (a.viewTitle || a.view) + (a.view === here ? ' · this view' : '');
    shown.filter((a) => !general(a) && a.view === here).forEach((a) => add(a.view, title(a), a));
    shown.filter((a) => !general(a) && a.view !== here).forEach((a) => add(a.view, title(a), a));
    shown.filter(general).forEach((a) => add('', 'General · no component', a));

    let html = '';
    for (const section of sections.values()) {
      html += `<div class="dla-sh">${esc(section.title)}</div>` + section.items.map((a) => this.card(a, here)).join('');
    }
    if (!shown.length && !this.composing) {
      html = `<div class="dla-empty">No annotations${this.filter === 'view' ? ' on this view' : ''} yet. Select what a note is about
        and press Add comment, or press <kbd>C</kbd> with a selection.</div>`;
    }
    this.querySelector('[data-items]').innerHTML = html;
    this.querySelector('[data-act="clear-done"]').hidden = !this.items.some((a) => !OPEN.includes(a.status));
    this.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === this.filter)));
  }

  card(a, here) {
    const closed = a.status === 'done' ? 'closed' : a.status === 'skipped' ? 'skipped' : a.status === 'working' ? 'working' : '';
    const chips =
      (a.targets ?? []).map((t) => `<span class="dla-chip">${esc(t.name)}</span>`).join('') +
      (a.point ? `<span class="dla-chip">${esc(a.point.short ?? 'Point')}</span>` : '');
    let state;
    let actions = '';
    switch (a.status) {
      case 'pending':
        state = 'Pending';
        actions = `<button class="dla-b" data-act="run">▶ Run</button><button class="dla-b plain" data-act="edit">Edit</button>`;
        break;
      case 'sent':
        state = 'Sent to Claude, waiting for it to pick this up';
        break;
      case 'working':
        state = 'Claude is working on this';
        break;
      case 'done':
        state = `Done${a.result ? ' · ' + esc(a.result) : ''}`;
        break;
      default:
        state = `Not done${a.result ? ' · ' + esc(a.result) : ''}`;
        actions = `<button class="dla-b" data-act="reopen">Reopen</button>`;
    }
    if (a.status !== 'working') {
      actions += `<button class="dla-b plain" data-act="delete" title="Delete">✕</button>`;
    }
    return `<div class="dla-c ${closed} ${a.view === here ? '' : 'other'}" data-id="${a.id}">
        <div class="dla-ct"><span class="dla-n">${a.id}</span>${chips}</div>
        <div class="dla-text">${esc(a.text)}</div>
        <div class="dla-st"><span class="dot"></span><span>${state}</span><span class="dla-sp"></span>${actions}</div>
      </div>`;
  }

  renderFooter() {
    const pending = this.items.filter((a) => a.status === 'pending').length;
    const button = this.querySelector('[data-act="run-all"]');
    button.textContent = pending ? `▶ Run all (${pending})` : 'Your turn, Claude';
    button.title = pending
      ? 'Hand over to Claude: fix every pending annotation and review what you and Copilot changed'
      : 'Hand over to Claude: review what you and Copilot changed';
    this.querySelector('[data-act="compose"]').disabled = this.composing && !this.editing;
  }

  // ---- composer ----

  compose(item) {
    this.composing = true;
    this.editing = item?.id ?? null;
    this.point = item?.point ?? null;
    this.detached = item ? [...(item.targets ?? [])] : [];
    this.targets = item ? this.detached : copilotSelection();
    this.textarea.value = item?.text ?? '';
    if (item) {
      copilot()?.eventbus?.emit('clear-selection', {});
    }
    copilot()?._uiState?.setForceSelectionEnabled?.(true);
    this.querySelector('[data-composer]').hidden = false;
    this.renderComposer();
    this.renderItems();
    this.renderFooter();
    this.textarea.focus();
  }

  stopComposing() {
    if (!this.composing) {
      return;
    }
    this.composing = false;
    this.editing = null;
    this.point = null;
    this.targets = [];
    this.detached = [];
    this.capture?.remove();
    copilot()?._uiState?.setForceSelectionEnabled?.(false);
    if (this.isConnected) {
      this.querySelector('[data-composer]').hidden = true;
      this.renderItems();
      this.renderFooter();
      this.draw();
    }
  }

  renderComposer() {
    const view = document.title || window.location.pathname;
    this.querySelector('[data-title]').textContent = this.editing ? `Editing #${this.editing}` : `New · ${view}`;
    const chips =
      this.targets
        .map((t, i) => `<span class="dla-chip b">${esc(t.name)}<button data-act="drop" data-i="${i}" title="Remove">×</button></span>`)
        .join('') +
      (this.point
        ? `<span class="dla-chip b">${esc(this.point.short)}<button data-act="drop-point" title="Remove">×</button></span>`
        : '');
    this.querySelector('[data-chips]').innerHTML =
      chips || `<span class="dla-hint">Nothing selected: a general comment.</span>`;
    const anchor = this.querySelector('[data-anchor]');
    anchor.hidden = !this.point;
    anchor.textContent = this.point ? this.point.lines.join('\n') : '';
    this.querySelector('[data-hint]').innerHTML = this.point
      ? `Drag the pin to move it · <kbd>Shift</kbd> + click a component to add it`
      : `<kbd>Click</kbd> select · <kbd>Shift</kbd> + click add or remove · or
         <button class="dla-lnk" data-act="point">place a point</button> where the target is a spot, not a component`;
    this.querySelector('[data-act="save"]').textContent = this.editing ? 'Save' : 'Add';
    this.querySelector('[data-act="save-run"]').textContent = this.editing ? 'Save and run' : 'Add and run';
    this.draw();
  }

  /**
   * Copilot's selection is the composer's selection. Copilot has no way to
   * deselect one of several from outside, so a target removed with its chip
   * leaves the rest "detached": kept here, outlined by this panel, and joined
   * by whatever is shift-clicked next. A plain click starts over, as always.
   */
  selectionChanged() {
    if (!this.composing) {
      return;
    }
    const selection = copilotSelection();
    if (!selection.length) {
      this.targets = this.detached;
    } else if (this.detached.length && this.shift) {
      const paths = new Set(selection.map((t) => t.treePath));
      this.targets = [...this.detached.filter((t) => !paths.has(t.treePath)), ...selection];
    } else {
      this.detached = [];
      this.targets = selection;
    }
    this.renderComposer();
    // The click that selected took the focus; typing goes on in the comment.
    this.textarea.focus();
  }

  drop(index) {
    this.detached = this.targets.filter((_, i) => i !== index);
    this.targets = this.detached;
    copilot()?.eventbus?.emit('clear-selection', {});
    this.renderComposer();
    this.textarea.focus();
  }

  placePoint() {
    const capture = document.createElement('div');
    capture.className = 'dla-capture';
    capture.innerHTML = '<span>Click where it should go · Esc cancels</span>';
    const done = () => {
      capture.remove();
      window.removeEventListener('keydown', onKey, true);
      this.textarea.focus();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        done();
      }
    };
    capture.addEventListener('click', (e) => {
      e.stopPropagation();
      this.point = describePoint(e.clientX, e.clientY) ?? this.point;
      done();
      this.renderComposer();
    });
    window.addEventListener('keydown', onKey, true);
    host().append(capture);
    this.capture = capture;
  }

  onKey(e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      this.save(e.ctrlKey || e.metaKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.stopComposing();
    } else {
      // Copilot's own shortcuts (arrows, Delete) are not meant for this text.
      e.stopPropagation();
    }
  }

  async save(run) {
    const text = this.textarea.value.trim();
    if (!text || this.saving) {
      return;
    }
    this.saving = true;
    const { guides, ...point } = this.point ?? {};
    const body = {
      text,
      targets: this.targets,
      point: this.point ? point : undefined,
      uiId: uiId(),
      browser: { w: window.innerWidth, h: window.innerHeight },
    };
    try {
      if (this.editing) {
        await post('annotations/update', { ...body, id: this.editing });
        if (run) {
          await post('annotations/run', { ids: [this.editing] });
        }
        this.stopComposing();
      } else {
        await post('annotations', { ...body, view: window.location.pathname, viewTitle: document.title, run });
        // Stay open and empty for the next one: one flow for one or many.
        this.textarea.value = '';
        this.point = null;
        this.targets = [];
        this.detached = [];
        copilot()?.eventbus?.emit('clear-selection', {});
        this.renderComposer();
        this.textarea.focus();
      }
      this.say(run ? this.handedOver : '');
    } catch (e) {
      this.say(`Could not save: ${e.message}`);
    } finally {
      this.saving = false;
    }
    await this.refresh();
  }

  handedOver = 'Handed over. Claude starts now if it is watching the dev loop, otherwise at your next prompt.';

  // ---- events ----

  async onClick(e) {
    const filter = e.target.closest('[data-filter]');
    if (filter) {
      this.filter = filter.dataset.filter;
      this.renderItems();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    const card = e.target.closest('[data-id]');
    const item = card && this.items.find((a) => a.id === Number(card.dataset.id));
    try {
      switch (act) {
        case 'compose':
          this.compose();
          break;
        case 'cancel':
          this.stopComposing();
          break;
        case 'save':
          await this.save(false);
          break;
        case 'save-run':
          await this.save(true);
          break;
        case 'point':
          this.placePoint();
          break;
        case 'drop':
          this.drop(Number(e.target.closest('[data-i]').dataset.i));
          break;
        case 'drop-point':
          this.point = null;
          this.renderComposer();
          break;
        case 'edit':
          this.compose(item);
          break;
        case 'run':
          await post('annotations/run', { ids: [item.id] });
          this.say(this.handedOver);
          break;
        case 'reopen':
          await post('annotations/reopen', { id: item.id });
          break;
        case 'delete':
          await post('annotations/delete', { id: item.id });
          break;
        case 'clear-done':
          await post('annotations/clear-done');
          break;
        case 'run-all':
          await post('your-turn');
          this.say(this.handedOver);
          break;
        default:
          if (item && item.view !== window.location.pathname) {
            copilot()?.eventbus?.emit('navigate', { path: item.view });
          }
          return;
      }
    } catch (error) {
      this.say(`That did not work: ${error.message}`);
    }
    if (act && !['compose', 'cancel', 'point', 'drop', 'drop-point', 'edit', 'save', 'save-run'].includes(act)) {
      await this.refresh();
    }
  }

  onHover(e) {
    const card = e.target.closest('[data-id]');
    this.setHovered(card ? Number(card.dataset.id) : null);
  }

  setHovered(id) {
    if (this.hovered !== id) {
      this.hovered = id;
      this.draw();
    }
  }

  // ---- pins, outlines and the point's measure lines ----

  draw() {
    if (!this.shown) {
      return;
    }
    const here = window.location.pathname;
    const own = this.getBoundingClientRect();
    const covered = (x, y) => x > own.left - 24 && x < own.right + 24 && y > own.top - 64 && y < own.bottom + 24;
    let html = '';
    const box = (target, dashed) => {
      const r = rectOf(target);
      if (r) {
        html += `<div class="dla-box ${dashed ? 'dash' : ''}" style="left:${r.left - 2}px;top:${r.top - 2}px;width:${r.width + 4}px;height:${
          r.height + 4
        }px"><span>${esc(target.name)}</span></div>`;
      }
    };
    const pin = (x, y, text, drag) => {
      if (drag || !covered(x, y)) {
        html += `<div class="dla-pin ${drag ? 'drag' : ''}" style="left:${x}px;top:${y}px">${text}</div>`;
      }
    };
    for (const a of this.items) {
      if (a.view !== here || !OPEN.includes(a.status) || a.id === this.editing) {
        continue;
      }
      if (a.point) {
        const p = pointPosition(a.point);
        if (p) {
          pin(p.x, p.y, a.id);
        }
      } else if (a.targets?.length) {
        const r = rectOf(a.targets[0]);
        if (r) {
          pin(r.right, r.top, a.id);
        }
      }
      if (a.id === this.hovered) {
        (a.targets ?? []).forEach((t) => box(t));
        if (a.point) {
          box(a.point.container, true);
        }
      }
    }
    if (this.composing) {
      this.detached.forEach((t) => box(t));
      if (this.point) {
        const p = pointPosition(this.point);
        if (p) {
          box(this.point.container, true);
          for (const g of this.point.guides ?? []) {
            const left = Math.min(g.x1, g.x2);
            const top = Math.min(g.y1, g.y2);
            html += `<div class="dla-g" style="left:${left}px;top:${top}px;width:${Math.max(2, Math.abs(g.x2 - g.x1))}px;height:${Math.max(
              2,
              Math.abs(g.y2 - g.y1),
            )}px"></div><div class="dla-gl" style="left:${(g.x1 + g.x2) / 2 + 12}px;top:${(g.y1 + g.y2) / 2 + (g.y1 === g.y2 ? 6 : -9)}px">${g.text}</div>`;
          }
          pin(p.x, p.y, '+', true);
        }
      }
    }
    const el = layer();
    if (this.dragging) {
      return;
    }
    el.innerHTML = html;
    el.querySelector('.dla-pin.drag')?.addEventListener('pointerdown', (e) => this.dragPoint(e));
  }

  dragPoint(e) {
    e.preventDefault();
    e.stopPropagation();
    const pinEl = e.currentTarget;
    pinEl.setPointerCapture(e.pointerId);
    this.dragging = true;
    const move = (m) => {
      pinEl.style.left = `${m.clientX}px`;
      pinEl.style.top = `${m.clientY}px`;
    };
    const up = (u) => {
      pinEl.removeEventListener('pointermove', move);
      pinEl.removeEventListener('pointerup', up);
      this.dragging = false;
      this.point = describePoint(u.clientX, u.clientY) ?? this.point;
      this.renderComposer();
    };
    pinEl.addEventListener('pointermove', move);
    pinEl.addEventListener('pointerup', up);
  }
}

if (!customElements.get(TAG)) {
  customElements.define(TAG, DevLoopAnnotationsPanel);
}

/** "Add comment" from anywhere: opens the panel if needed, with the composer. */
function addComment() {
  const panel = document.querySelector('copilot-main')?.shadowRoot?.querySelector(TAG) ?? document.querySelector(TAG);
  if (panel?.shown) {
    if (!panel.composing) {
      panel.compose();
    }
    return;
  }
  composeWhenOpened = true;
  const panels = copilot()?._sectionPanelUiState;
  panels?.openPanel?.(TAG);
  panels?.bringToFront?.(TAG);
  // An element Copilot kept from an earlier opening is not connected anew.
  setTimeout(() => {
    const again = document.querySelector('copilot-main')?.shadowRoot?.querySelector(TAG) ?? document.querySelector(TAG);
    if (composeWhenOpened && again?.shown) {
      composeWhenOpened = false;
      again.compose();
    }
  }, 300);
}

const plugin = {
  init(api) {
    api.addPanel({
      header: 'Annotations',
      tag: TAG,
      individual: true,
      // Just above the toolbar's usual corner. The panel has a fixed height
      // (STYLE), so its top can be worked out before it is shown.
      position: {
        left: Math.max(16, window.innerWidth - 384),
        top: Math.max(16, window.innerHeight - 136 - Math.min(512, window.innerHeight - 176)),
      },
      toolbarOptions: {
        allowedModesWithOrder: { edit: 20, test: 3 },
        iconKey: 'chatBubble',
      },
    });
    // Copilot's context menu can't be extended from a plugin, so until it has
    // an "Add comment" entry, C on a selection is the shortcut for it.
    copilot()?.eventbus?.on('keyboard-event', (e) => {
      const event = e.detail?.event;
      const typing = event?.composedPath?.().some((el) => el instanceof Element && el.matches?.('input, textarea, [contenteditable]'));
      if (event?.type === 'keydown' && event.key === 'c' && !event.ctrlKey && !event.metaKey && !event.altKey && !typing) {
        if (copilotSelection().length) {
          event.preventDefault();
          addComment();
        }
      }
    });
  },
};

// Copilot's bootstrap resets window.Vaadin.copilot.plugins to [], so wait for it
// (_uiState is set in the same statement) before queueing. Once Copilot has
// loaded its own plugins it runs the queue and replaces push, so either order
// after that works. Gives up after a minute: no Copilot on this page.
let tries = 0;
const register = () => {
  const c = copilot();
  if (c?._uiState && c.plugins) {
    c.plugins.push(plugin);
  } else if (tries++ < 300) {
    setTimeout(register, 200);
  }
};
register();
