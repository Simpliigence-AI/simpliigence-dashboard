/**
 * Renders a stored account section as React elements. The HTML is parsed into an inert document and
 * only allowlisted tags, classes, links and percentage offsets are carried over, so nothing stored
 * can run. "#account-section" links open that section in the page.
 */
import { createElement, useMemo, type MouseEvent, type ReactNode } from 'react';

const TAGS = new Set(['a', 'b', 'br', 'dd', 'details', 'div', 'dl', 'dt', 'em', 'h4', 'i', 'li', 'ol', 'p', 'small', 'span', 'strong',
  'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'ul']);
const CLASSES = new Set(['attn', 'axis', 'ct', 'done', 'facts', 'hold', 'late', 'lk', 'meets', 'nc', 'note', 'nr', 'num', 'pd', 'plan', 'pn',
  'prog', 'scroll', 'stack', 'tag', 'todaykey', 'todo', 'track', 'two', 'who']);
const NO_TEXT = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr']);
const PERCENT = /^\d{1,3}(\.\d+)?%$/;

function render(node: Node, key: number, onJump: (id: string) => void): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return NO_TEXT.has(node.parentElement?.localName ?? '') ? null : node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const el = node as HTMLElement;
  const tag = el.localName;
  if (!TAGS.has(tag)) return null;
  const props: Record<string, unknown> = { key };
  const cls = [...el.classList].filter((c) => CLASSES.has(c)).join(' ');
  if (cls) props.className = cls;
  const { left, width } = el.style;
  if (PERCENT.test(left)) props.style = { left, ...(PERCENT.test(width) ? { width } : {}) };
  if (el.dataset.l) props['data-l'] = el.dataset.l;
  if (el.getAttribute('aria-hidden') === 'true') props['aria-hidden'] = true;
  if (cls.includes('scroll')) Object.assign(props, { tabIndex: 0, role: 'region', 'aria-label': el.getAttribute('aria-label') ?? 'Table' });
  if (el instanceof HTMLTableCellElement) {
    if (el.colSpan > 1) props.colSpan = el.colSpan;
    if (el.rowSpan > 1) props.rowSpan = el.rowSpan;
  }
  if (tag === 'details' && el.hasAttribute('open')) props.open = true;
  if (tag === 'th') props.scope = el.getAttribute('scope') === 'row' ? 'row' : 'col';
  if (tag === 'a') {
    const href = el.getAttribute('href') ?? '';
    if (/^#[a-z0-9]+-[a-z0-9]+$/.test(href)) {
      const [account, section] = href.slice(1).split('-');
      Object.assign(props, {
        href: `?account=${account}&section=${section}`,
        onClick: (e: MouseEvent) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); onJump(href.slice(1)); },
      });
    } else if (/^https:\/\//i.test(href)) Object.assign(props, { href, target: '_blank', rel: 'noopener noreferrer' });
    else if (/^mailto:/i.test(href)) props.href = href;
  }
  if (tag === 'br') return createElement(tag, props);
  return createElement(tag, props, [...el.childNodes].map((c, i) => render(c, i, onJump)));
}

export function AccountRichText({ html, onJump }: { html: string; onJump: (id: string) => void }) {
  const nodes = useMemo(
    () => [...new DOMParser().parseFromString(html, 'text/html').body.childNodes].map((n, i) => render(n, i, onJump)),
    [html, onJump],
  );
  return <div className="acct-body">{nodes}</div>;
}
