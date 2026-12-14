// A point on the page, in words. Shared by the Annotations panel (which gets
// the components from Copilot's tree) and the reviewers' feedback widget
// (which finds them in the DOM): both pass nodes shaped like Copilot's,
// {name, nameAndIdentifier, element, parent, children, depth}.

const px = (n) => `${Math.round(n)} px`;
const size = (r) => `${Math.round(r.width)} x ${Math.round(r.height)}`;

const CONTAINERS =
  /layout|scroller|card|details|tabsheet|accordion-panel|dialog|^div$|^section$|^main$|^form$|^article$|^aside$|^header$|^footer$|^nav$/;

/**
 * A point, in words: the layout it is in, where it falls among the layout's
 * children, and pixel distances to the nearest child and to the layout's edges.
 * Every pixel is inside some layout, so there is always an anchor.
 */
export function describePoint(nodes, x, y, describe) {
  const boxes = [];
  for (const n of nodes) {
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
