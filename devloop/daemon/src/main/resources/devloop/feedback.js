// The dev loop's feedback widget: what someone gets who opens the app through
// the share link (`vdx share`, or Share in the Annotations panel). They can use
// the app and leave notes about it - on components, on a spot, or in general -
// and nothing else: no Copilot, no list of other notes, no way to run anything.
// The app enforces that (DevLoopCopilotPlugin lets a tunnel request post
// feedback only); this script is just the form.
//
// A note lands in the developer's Annotations panel as feedback to accept or
// dismiss. Claude sees it only once accepted.
//
// There is no Copilot here, so components are found in the DOM: Flow's client
// knows the server-side node of an element, and the app turns that into source
// lines exactly as for the developer's own annotations.

import { describePoint } from './point.js';

const base = new URL('.', import.meta.url).href;
const TAG = 'devloop-feedback';
const NAME_KEY = 'devloop-feedback-name';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---- Flow components in the DOM ---------------------------------------------

const client = () => Object.values(window.Vaadin?.Flow?.clients ?? {}).find((c) => typeof c?.getNodeId === 'function');

function nodeId(element) {
  try {
    const id = client()?.getNodeId(element);
    return Number.isInteger(id) && id >= 0 ? id : -1;
  } catch (e) {
    return -1;
  }
}

function nameOf(element, id) {
  let java;
  try {
    java = client()?.getNodeInfo?.(id)?.javaClass;
  } catch (e) {
    // Not in development mode: the tag will do.
  }
  if (java) {
    return java.substring(java.lastIndexOf('.') + 1).replace(/^.*\$/, '');
  }
  return element.localName
    .replace(/^vaadin-/, '')
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}

function identifierOf(element, leaf) {
  const text = (typeof element.label === 'string' && element.label) || element.getAttribute('aria-label') || (leaf ? element.textContent : '');
  const short = (text ?? '').trim().replace(/\s+/g, ' ');
  return short && short.length <= 32 ? ` "${short}"` : '';
}

/** The page's Flow components as a tree, shaped like Copilot's (see point.js). */
function components() {
  const nodes = [];
  const walk = (element, parent, depth) => {
    for (const child of element.children) {
      if (child.localName === TAG || child.localName === 'vaadin-dev-tools' || child.localName === 'copilot-main') {
        continue;
      }
      const id = nodeId(child);
      if (id < 0) {
        walk(child, parent, depth);
        continue;
      }
      const node = { element: child, parent, children: [], depth, node: { nodeId: id }, name: nameOf(child, id) };
      parent?.children.push(node);
      nodes.push(node);
      walk(child, node, depth + 1);
      node.nameAndIdentifier = node.name + identifierOf(child, !node.children.length);
    }
  };
  walk(document.body, null, 0);
  return nodes;
}

/** A path the developer's browser can follow to the same element. */
function cssPath(element) {
  const parts = [];
  for (let el = element; el && el !== document.body; el = el.parentElement) {
    let n = 1;
    for (let s = el.previousElementSibling; s; s = s.previousElementSibling) {
      n += s.localName === el.localName ? 1 : 0;
    }
    // Flow's container element is named after the session: any element there.
    parts.unshift(el.localName.startsWith('flow-container-') ? '*' : `${CSS.escape(el.localName)}:nth-of-type(${n})`);
    if (!el.parentElement) {
      return undefined;
    }
  }
  return ['body', ...parts].join(' > ');
}

function describe(node) {
  const r = node.element.getBoundingClientRect();
  return {
    name: node.nameAndIdentifier || node.name,
    uiId: client()?.getUIId?.(),
    nodeId: node.node.nodeId,
    tag: node.element.localName,
    css: cssPath(node.element),
    x: Math.round(r.left),
    y: Math.round(r.top),
    w: Math.round(r.width),
    h: Math.round(r.height),
  };
}

// ---- The widget --------------------------------------------------------------

const STYLE = `
  :host { all: initial; position: fixed; inset: 0; z-index: 2147483000; pointer-events: none; font: 13px/18px system-ui, sans-serif;
    --blue: #3266e4; --bg: #fff; --fg: #14171c; --line: rgba(20,23,28,.16); --soft: rgba(20,23,28,.06); --dim: rgba(20,23,28,.62); color: var(--fg); }
  @media (prefers-color-scheme: dark) {
    :host { --bg: #1d2026; --fg: #e9ebef; --line: rgba(233,235,239,.2); --soft: rgba(233,235,239,.08); --dim: rgba(233,235,239,.65); }
  }
  [hidden] { display: none !important; }
  .open, .card { pointer-events: auto; position: absolute; right: 16px; bottom: 16px; box-shadow: 0 4px 24px rgba(0,0,0,.25); }
  .open { all: unset; pointer-events: auto; position: absolute; right: 16px; bottom: 16px; cursor: pointer; padding: 7px 14px; border-radius: 18px;
    background: var(--blue); color: #fff; font: 600 13px/18px system-ui, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.3); }
  .card { box-sizing: border-box; width: min(22rem, calc(100vw - 32px)); display: flex; flex-direction: column; gap: 8px; padding: 12px;
    border-radius: 12px; border: 1px solid var(--line); background: var(--bg); }
  .head { display: flex; align-items: center; gap: 8px; font-weight: 600; }
  .sp { flex: 1; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .chip { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 0 7px; border-radius: 9px; font-size: 12px;
    background: color-mix(in srgb, var(--blue) 16%, transparent); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .chip button { all: unset; cursor: pointer; opacity: .6; font-size: 14px; line-height: 1; }
  textarea, input { box-sizing: border-box; width: 100%; padding: 6px 8px; border: 1px solid var(--line); border-radius: 8px; background: transparent;
    color: inherit; font: inherit; }
  textarea { min-height: 4.5rem; resize: vertical; }
  textarea:focus, input:focus { outline: 2px solid var(--blue); outline-offset: -1px; }
  .hint { font-size: 11px; line-height: 16px; color: var(--dim); }
  kbd { font: inherit; padding: 0 4px; border: 1px solid var(--line); border-radius: 4px; }
  .lnk { all: unset; cursor: pointer; color: var(--blue); text-decoration: underline; }
  .anc { font-size: 11px; line-height: 16px; padding: 4px 8px; border-left: 2px solid var(--blue); color: var(--dim); white-space: pre-wrap; }
  .row { display: flex; align-items: center; gap: 8px; }
  .b { all: unset; cursor: pointer; padding: 3px 12px; border-radius: 7px; border: 1px solid var(--line); font-size: 12px; }
  .b.pri { background: var(--blue); border-color: var(--blue); color: #fff; font-weight: 600; }
  .b.plain { border-color: transparent; color: var(--dim); }
  .layer { position: absolute; inset: 0; pointer-events: none; font: 600 11px/18px system-ui, sans-serif; }
  .box { position: absolute; box-sizing: border-box; border: 2px solid var(--blue); border-radius: 3px; background: rgba(50,102,228,.08); }
  .box.hover { border-style: dashed; background: none; }
  .box span { position: absolute; left: -2px; bottom: 100%; padding: 0 5px; background: var(--blue); color: #fff; white-space: nowrap; border-radius: 3px 3px 0 0; }
  .pin { position: absolute; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 9px; background: var(--blue); color: #fff; text-align: center;
    box-shadow: 0 0 0 2px #fff, 0 1px 4px rgba(0,0,0,.4); }
  .g { position: absolute; background: #e5484d; }
  .gl { position: absolute; padding: 0 4px; border-radius: 3px; background: #e5484d; color: #fff; white-space: nowrap; }
  .banner { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); padding: 2px 10px; border-radius: 12px; background: #14171c; color: #fff;
    font: 600 12px/20px system-ui, sans-serif; }
`;

class DevLoopFeedback extends HTMLElement {
  open = false;
  picked = []; // { target, element }
  point = null;
  placing = false;
  hover = null;
  sent = 0;

  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${STYLE}</style>
      <div class="layer"></div>
      <div class="banner" hidden>Click where it should go · Esc cancels</div>
      <button class="open" data-act="open">Give feedback</button>
      <div class="card" hidden>
        <div class="head"><span>Feedback on this page</span><span class="sp"></span><button class="b plain" data-act="close" title="Esc">Close</button></div>
        <div class="chips"></div>
        <div class="anc" hidden></div>
        <textarea placeholder="What should change?"></textarea>
        <div class="hint" data-hint></div>
        <div class="row">
          <input placeholder="Your name" maxlength="60" style="flex:1">
          <button class="b pri" data-act="send" title="Ctrl+Enter">Send</button>
        </div>
        <div class="hint" data-msg></div>
      </div>`;
    this.$ = (selector) => root.querySelector(selector);
    this.text = this.$('textarea');
    this.name = this.$('input');
    try {
      this.name.value = localStorage.getItem(NAME_KEY) ?? '';
    } catch (e) {
      // Private mode: the name is asked for again.
    }
    root.addEventListener('click', (e) => this.onClick(e));
    this.text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.send();
      }
      e.stopPropagation();
    });
    this.name.addEventListener('keydown', (e) => e.stopPropagation());

    // While the form is open, the page is for pointing at, not for using.
    const own = (e) => e.composedPath().includes(this);
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu']) {
      window.addEventListener(
        type,
        (e) => {
          if (!this.open || own(e)) {
            return;
          }
          e.preventDefault();
          e.stopImmediatePropagation();
          if (type === 'click') {
            this.pick(e);
          }
        },
        true,
      );
    }
    window.addEventListener(
      'mousemove',
      (e) => {
        if (this.open) {
          this.hover = own(e) || this.placing ? null : this.find(e);
          this.draw();
        }
      },
      true,
    );
    window.addEventListener(
      'keydown',
      (e) => {
        if (this.open && e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (this.placing) {
            this.setPlacing(false);
          } else {
            this.setOpen(false);
          }
        }
      },
      true,
    );
    // The measure lines are where the point was placed; they don't follow a scroll.
    window.addEventListener(
      'scroll',
      () => {
        if (this.point) {
          this.point.guides = [];
        }
        this.draw();
      },
      true,
    );
    window.addEventListener('resize', () => this.draw());
  }

  /** The innermost component under the pointer. */
  find(e) {
    return e.composedPath().find((el) => el instanceof Element && el !== document.body && el !== document.documentElement && nodeId(el) >= 0);
  }

  pick(e) {
    if (this.placing) {
      this.point = describePoint(components(), e.clientX, e.clientY, describe) ?? this.point;
      this.setPlacing(false);
      this.render();
      return;
    }
    const element = this.find(e);
    const node = element && components().find((n) => n.element === element);
    if (!node) {
      if (!e.shiftKey) {
        this.picked = [];
      }
    } else if (e.shiftKey) {
      const at = this.picked.findIndex((p) => p.element === element);
      if (at >= 0) {
        this.picked.splice(at, 1);
      } else {
        this.picked.push({ target: describe(node), element });
      }
    } else {
      this.picked = [{ target: describe(node), element }];
    }
    this.render();
    this.text.focus();
  }

  setOpen(open) {
    this.open = open;
    this.$('.card').hidden = !open;
    this.$('.open').hidden = open;
    if (!open) {
      this.setPlacing(false);
      this.hover = null;
    } else {
      this.say(this.sent ? `Sent ${this.sent} so far. Thank you.` : '');
      this.text.focus();
    }
    this.render();
  }

  setPlacing(placing) {
    this.placing = placing;
    this.$('.banner').hidden = !placing;
    this.style.cursor = placing ? 'crosshair' : '';
    document.documentElement.style.cursor = placing ? 'crosshair' : '';
  }

  say(message) {
    this.$('[data-msg]').textContent = message;
  }

  render() {
    const chips =
      this.picked.map((p, i) => `<span class="chip">${esc(p.target.name)}<button data-act="drop" data-i="${i}" title="Remove">×</button></span>`).join('') +
      (this.point ? `<span class="chip">${esc(this.point.short)}<button data-act="drop-point" title="Remove">×</button></span>` : '');
    this.$('.chips').innerHTML = chips || `<span class="hint">Nothing picked: a general comment.</span>`;
    const anchor = this.$('.anc');
    anchor.hidden = !this.point;
    anchor.textContent = this.point ? (this.point.lines.find((line) => line.startsWith('in ')) ?? this.point.short) : '';
    this.$('[data-hint]').innerHTML = `<kbd>Click</kbd> what it is about · <kbd>Shift</kbd> + click for several · or
      <button class="lnk" data-act="point">${this.point ? 'move the point' : 'place a point'}</button> on a spot. Close this to use the app.`;
    this.draw();
  }

  draw() {
    let html = '';
    if (this.open) {
      const box = (element, name, hover) => {
        if (element?.isConnected) {
          const r = element.getBoundingClientRect();
          html += `<div class="box ${hover ? 'hover' : ''}" style="left:${r.left - 2}px;top:${r.top - 2}px;width:${r.width + 4}px;height:${r.height + 4}px">${
            name ? `<span>${esc(name)}</span>` : ''
          }</div>`;
        }
      };
      this.picked.forEach((p) => box(p.element, p.target.name));
      if (this.hover && !this.picked.some((p) => p.element === this.hover)) {
        box(this.hover, '', true);
      }
      const anchor = this.point && document.querySelector(this.point.container.css ?? TAG)?.getBoundingClientRect();
      if (anchor) {
        const x = anchor.left + this.point.fx * anchor.width;
        const y = anchor.top + this.point.fy * anchor.height;
        for (const g of this.point.guides ?? []) {
          html += `<div class="g" style="left:${Math.min(g.x1, g.x2)}px;top:${Math.min(g.y1, g.y2)}px;width:${Math.max(2, Math.abs(g.x2 - g.x1))}px;height:${Math.max(
            2,
            Math.abs(g.y2 - g.y1),
          )}px"></div><div class="gl" style="left:${(g.x1 + g.x2) / 2 + 12}px;top:${(g.y1 + g.y2) / 2 + (g.y1 === g.y2 ? 6 : -9)}px">${g.text}</div>`;
        }
        html += `<div class="pin" style="left:${x}px;top:${y}px">+</div>`;
      }
    }
    this.$('.layer').innerHTML = html;
  }

  onClick(e) {
    const act = e.target.closest?.('[data-act]')?.dataset.act;
    switch (act) {
      case 'open':
        this.setOpen(true);
        break;
      case 'close':
        this.setOpen(false);
        break;
      case 'send':
        this.send();
        break;
      case 'point':
        this.setPlacing(true);
        break;
      case 'drop':
        this.picked.splice(Number(e.target.closest('[data-i]').dataset.i), 1);
        this.render();
        break;
      case 'drop-point':
        this.point = null;
        this.render();
        break;
      default:
    }
  }

  async send() {
    const text = this.text.value.trim();
    if (!text || this.sending) {
      return;
    }
    this.sending = true;
    try {
      localStorage.setItem(NAME_KEY, this.name.value.trim());
    } catch (e) {
      // Not remembered, then.
    }
    const { guides, ...point } = this.point ?? {};
    try {
      const response = await fetch(base + 'feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          from: this.name.value.trim(),
          targets: this.picked.map((p) => p.target),
          point: this.point ? point : undefined,
          uiId: client()?.getUIId?.(),
          view: window.location.pathname,
          viewTitle: document.title,
          browser: { w: window.innerWidth, h: window.innerHeight },
        }),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      this.sent++;
      this.text.value = '';
      this.picked = [];
      this.point = null;
      this.say(`Sent. Thank you${this.sent > 1 ? ` (${this.sent} so far)` : ''}. Add another, or close this to use the app.`);
      this.render();
      this.text.focus();
    } catch (error) {
      this.say(`That did not go through (${error.message}). Your text is still here.`);
    } finally {
      this.sending = false;
    }
  }
}

if (!customElements.get(TAG)) {
  customElements.define(TAG, DevLoopFeedback);
  document.documentElement.append(document.createElement(TAG));
}
