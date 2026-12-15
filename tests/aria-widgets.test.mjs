import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { compileAriaWidgets, validateAriaContract } from '../scripts/build-tokens.mjs';
import { checkAriaWidgets } from '../scripts/check-aria-widgets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONTRACT_PATH = path.join(REPO_ROOT, 'design', 'aria-widgets.contract.json');
const DIST_HELPER_PATH = path.join(REPO_ROOT, 'packages', 'tokens', 'dist', 'aria-widgets.js');

function createMockElement(tagName, attrs = {}) {
  const attributes = new Map(Object.entries(attrs));
  const listeners = new Map();
  const classes = new Set();
  const children = [];
  let focused = false;
  const el = {
    tagName: tagName.toUpperCase(),
    id: attrs.id || '',
    disabled: Boolean(attrs.disabled),
    hidden: false,
    textContent: '',
    children,
    classList: {
      toggle(cls, force) {
        if (force) classes.add(cls);
        else classes.delete(cls);
      },
      contains(cls) {
        return classes.has(cls);
      },
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
      if (name === 'id') el.id = String(value);
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const fns = listeners.get(event.type);
      if (fns) {
        for (const fn of fns) fn(event);
      }
    },
    querySelectorAll(selector) {
      if (selector === '[role="tab"]') {
        return children.filter((child) => child.getAttribute('role') === 'tab');
      }
      return [];
    },
    focus() {
      focused = true;
    },
    get isFocused() {
      return focused;
    },
    click() {
      el.clicked = (el.clicked || 0) + 1;
    },
  };
  return el;
}

test('design/aria-widgets.contract.json validates and compiles deterministically', () => {
  const contract = JSON.parse(fs.readFileSync(CONTRACT_PATH, 'utf8'));
  assert.doesNotThrow(() => validateAriaContract(contract));
  const first = compileAriaWidgets(contract);
  const second = compileAriaWidgets(contract);
  assert.deepEqual(first, second);
  assert.ok(first['aria-widgets.js'].includes('globalScope.SHS_ARIA'));
});

test('checkAriaWidgets verifies committed dist artifacts without drift', () => {
  const result = checkAriaWidgets();
  assert.equal(result.ok, true);
  assert.ok(result.checkedArtifacts.includes('aria-widgets.js'));
  assert.ok(result.checkedArtifacts.includes('aria-widgets.contract.json'));
});

test('SHS_ARIA vanilla helper supports ArrowLeft, ArrowRight, Home, End, toggle pressed, and live status', () => {
  const source = fs.readFileSync(DIST_HELPER_PATH, 'utf8');
  const panels = new Map();
  const sandbox = {
    globalThis: {},
    document: {
      activeElement: null,
      getElementById(id) {
        return panels.get(id) || null;
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);

  const api = sandbox.SHS_ARIA;
  assert.ok(api, 'SHS_ARIA should be attached to globalThis');

  const tablist = createMockElement('div');
  const t1 = createMockElement('button', { id: 'tab-1', role: 'tab', 'aria-selected': 'true', 'aria-controls': 'panel-1' });
  const t2 = createMockElement('button', { id: 'tab-2', role: 'tab', 'aria-selected': 'false', 'aria-controls': 'panel-2' });
  const t3 = createMockElement('button', { id: 'tab-3', role: 'tab', 'aria-selected': 'false', 'aria-controls': 'panel-3' });
  tablist.children.push(t1, t2, t3);

  const p1 = createMockElement('div', { id: 'panel-1' });
  const p2 = createMockElement('div', { id: 'panel-2' });
  const p3 = createMockElement('div', { id: 'panel-3' });
  panels.set('panel-1', p1);
  panels.set('panel-2', p2);
  panels.set('panel-3', p3);

  const selected = [];
  api.initTabs(tablist, {
    managePanels: true,
    onSelect(tab) {
      selected.push(tab.id);
    },
  });

  assert.equal(t1.getAttribute('tabindex'), '0');
  assert.equal(t2.getAttribute('tabindex'), '-1');
  assert.equal(p1.hidden, false);
  assert.equal(p2.hidden, true);

  let prevented = false;
  tablist.dispatchEvent({ type: 'keydown', key: 'ArrowRight', target: t1, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(t2.getAttribute('aria-selected'), 'true');
  assert.equal(t2.getAttribute('tabindex'), '0');
  assert.equal(t1.getAttribute('tabindex'), '-1');
  assert.equal(p2.hidden, false);
  assert.equal(p1.hidden, true);
  assert.deepEqual(selected, ['tab-2']);

  tablist.dispatchEvent({ type: 'keydown', key: 'End', target: t2, preventDefault: () => {} });
  assert.equal(t3.getAttribute('aria-selected'), 'true');

  tablist.dispatchEvent({ type: 'keydown', key: 'Home', target: t3, preventDefault: () => {} });
  assert.equal(t1.getAttribute('aria-selected'), 'true');

  tablist.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', target: t1, preventDefault: () => {} });
  assert.equal(t3.getAttribute('aria-selected'), 'true');

  const toggle = createMockElement('button');
  const toggleCtrl = api.initToggleButton(toggle, { pressed: false });
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  toggleCtrl.setPressed(true);
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');

  const statusEl = createMockElement('p');
  api.announceStatus(statusEl, 'Build succeeded');
  assert.equal(statusEl.getAttribute('role'), 'status');
  assert.equal(statusEl.getAttribute('aria-live'), 'polite');
  assert.equal(statusEl.getAttribute('aria-atomic'), 'true');
  assert.equal(statusEl.textContent, 'Build succeeded');
});
