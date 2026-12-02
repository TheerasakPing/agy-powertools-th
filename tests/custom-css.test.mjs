import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import {
  CUSTOM_CSS_MAX_BYTES,
  loadCustomCss,
  nativeSource,
  saveCustomCss,
  startNativeIntegration,
  swarmI18nSource
} from '../lib/native-host.mjs';
import { createSettingsStore, DEFAULT_SETTINGS, exportSettingsPayload, sanitizeImportedSettings } from '../lib/settings.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

function makeTempDir(prefix = 'agy-custom-css-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

function makeHubVm({ initialSettings = {}, customCss = '', customCssRevision = 0, hostHandler = null } = {}) {
  const nodes = [];
  const element = () => ({
    dataset: {}, setAttribute() {}, addEventListener() {},
    append(child) { child.parentNode = this; },
    remove() { this.parentNode = null; }
  });
  const head = element();
  const document = {
    readyState: 'complete', head, body: element(),
    documentElement: { toggleAttribute() {}, removeAttribute() {} },
    createElement() { const node = element(); nodes.push(node); return node; },
    getElementById(id) { return nodes.find(node => node.id === id && node.parentNode); },
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null
  };
  let env = null;
  let stored = { ...DEFAULT_SETTINGS, enabled: true, customCssEnabled: true, ...initialSettings };
  const ctx = vm.createContext({
    document, location: { pathname: '/' }, AbortController,
    React: { createElement() { return {}; } }, ReactDOM: { createRoot() {} }, HC() {},
    __agyNativeAdapter: { wrap() {}, installPage: () => true },
    __agyDefaultSettings: DEFAULT_SETTINGS,
    __agyInitialSettings: stored,
    __agyCustomCss: customCss,
    __agyCustomCssRevision: customCssRevision,
    __agyPanels(value) { env = value; return { dispose() {} }; },
    __agyPowertoolsHost(raw) {
      const req = JSON.parse(raw);
      if (hostHandler) {
        hostHandler(req, reply => queueMicrotask(() => ctx.__agyPowertoolsReceive?.(req.id, reply)), () => stored, next => { stored = next; });
        return;
      }
      if (req.method === 'settings.set') stored = { ...stored, ...req.settings };
      else if (req.method === 'settings.reset') stored = { ...DEFAULT_SETTINGS };
      else if (req.method === 'settings.import') stored = { ...stored, ...(req.payload?.settings || {}) };
      queueMicrotask(() => {
        if (req.method === 'settings.import') {
          ctx.__agyPowertoolsReceive?.(req.id, { settings: stored, appliedCount: 1, importedKeys: Object.keys(req.payload?.settings || {}), skippedKeys: [] });
        } else if (req.method.startsWith('settings.')) {
          ctx.__agyPowertoolsReceive?.(req.id, stored);
        } else if (req.method === 'i18n.pack') {
          ctx.__agyPowertoolsReceive?.(req.id, { pack: null, custom: [] });
        } else {
          ctx.__agyPowertoolsReceive?.(req.id, {});
        }
      });
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}
  });
  vm.runInContext(readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8'), ctx);
  return { ctx, document, env: () => env };
}

test('loadCustomCss and saveCustomCss persist UTF-8 CSS safely, enforce 256 KB cap, and clear cleanly', () => {
  const tmp = makeTempDir();
  try {
    assert.equal(loadCustomCss(tmp.dir), '');

    const sample = '/* Hide archive button */\r\n.agy-row-actions [data-testid="conversation-archive-button"] { display: none !important; }\r\n';
    const saved = saveCustomCss(tmp.dir, sample);
    assert.equal(saved.ok, true);
    assert.equal(saved.path, join(tmp.dir, 'custom.css'));
    assert.equal(saved.maxBytes, CUSTOM_CSS_MAX_BYTES);
    assert.equal(saved.css, sample.replaceAll('\r\n', '\n'));
    assert.equal(saved.bytes, Buffer.byteLength(saved.css, 'utf8'));
    assert.equal(loadCustomCss(tmp.dir), saved.css);

    assert.throws(() => saveCustomCss(tmp.dir, 123), TypeError);
    assert.throws(() => saveCustomCss(tmp.dir, 'a'.repeat(CUSTOM_CSS_MAX_BYTES + 1)), /256 KB/);
    assert.equal(loadCustomCss(tmp.dir), saved.css, 'Failed oversized save must not corrupt existing custom.css');

    const limit = 'x'.repeat(CUSTOM_CSS_MAX_BYTES);
    writeFileSync(join(tmp.dir, 'custom.css'), limit, 'utf8');
    assert.equal(loadCustomCss(tmp.dir), limit);
    writeFileSync(join(tmp.dir, 'custom.css'), `${limit}x`, 'utf8');
    assert.equal(loadCustomCss(tmp.dir), '');

    // Clearing via empty string works cleanly
    const cleared = saveCustomCss(tmp.dir, '');
    assert.equal(cleared.ok, true);
    assert.equal(cleared.bytes, 0);
    assert.equal(loadCustomCss(tmp.dir), '');
  } finally {
    tmp.clean();
  }
});

test('custom.css symlink is rejected without modifying the target', t => {
  const tmp = makeTempDir();
  try {
    const target = join(tmp.dir, 'other.css');
    const path = join(tmp.dir, 'custom.css');
    const css = '.target { color: red; }';
    writeFileSync(target, css);
    try {
      symlinkSync(target, path, 'file');
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') {
        t.skip('Windows requires permission to create file symlinks');
        return;
      }
      throw error;
    }
    assert.equal(loadCustomCss(tmp.dir), '');
    assert.throws(() => saveCustomCss(tmp.dir, ''), /symbolic link/);
    assert.equal(readFileSync(target, 'utf8'), css);
  } finally {
    tmp.clean();
  }
});

test('Hub applies an explicit false immediately, retains it for CSS-only updates, and ignores stale revisions', () => {
  const { ctx, document } = makeHubVm();
  try {
    const css = '.test { color: red; }';
    const id = 'agy-powertools-custom-css';
    ctx.__agyApplyCustomCss(css, true, 7);
    assert.equal(document.getElementById(id)?.textContent, css);
    ctx.__agyApplyCustomCss(css, false);
    assert.equal(document.getElementById(id), undefined);
    assert.equal(ctx.__agyCustomCssAppliedRev, 7);
    assert.equal(ctx.__agyCustomCssAppliedActive, false);
    ctx.__agyApplyCustomCss('.test { color: blue; }');
    assert.equal(document.getElementById(id), undefined);
    // Stale lower revision must not resurrect CSS or roll back state
    ctx.__agyApplyCustomCss('.stale { color: green; }', true, 6);
    assert.equal(document.getElementById(id), undefined);
    assert.equal(ctx.__agyCustomCssAppliedRev, 7);
    assert.equal(ctx.__agyCustomCssAppliedActive, false);
  } finally {
    ctx.__agyPowertools.dispose();
  }
});

test('local options toggles (customCssEnabled / enabled) take effect immediately without being suppressed by stale hostCustomCssActive', async () => {
  const { ctx, document, env } = makeHubVm({ customCss: '.a { color: red; }', customCssRevision: 1 });
  const id = 'agy-powertools-custom-css';
  try {
    // 1. Host pushes an explicit active=true broadcast (latches hostCustomCssActive)
    ctx.__agyApplyCustomCss('.a { color: red; }', true, 2);
    assert.equal(document.getElementById(id)?.textContent, '.a { color: red; }');
    assert.equal(ctx.__agyCustomCssAppliedActive, true);

    // 2. User toggles customCssEnabled OFF locally (no async CDP broadcast delivered yet)
    await env().change({ customCssEnabled: false });
    assert.equal(document.getElementById(id), undefined, 'Disabling customCssEnabled must immediately remove injected style');
    assert.equal(ctx.__agyCustomCssAppliedActive, false);

    // 3. User toggles customCssEnabled back ON locally
    await env().change({ customCssEnabled: true });
    assert.equal(document.getElementById(id)?.textContent, '.a { color: red; }', 'Re-enabling customCssEnabled must immediately re-apply style');
    assert.equal(ctx.__agyCustomCssAppliedActive, true);

    // 4. Host pushes explicit active=true again, then user disables Powertools master toggle locally
    ctx.__agyApplyCustomCss('.a { color: blue; }', true, 3);
    assert.equal(document.getElementById(id)?.textContent, '.a { color: blue; }');
    await env().change({ enabled: false });
    assert.equal(document.getElementById(id), undefined, 'Disabling Powertools master switch must immediately remove style');
    assert.equal(ctx.__agyCustomCssAppliedActive, false);

    // 5. Re-enabling Powertools restores style immediately
    await env().change({ enabled: true });
    assert.equal(document.getElementById(id)?.textContent, '.a { color: blue; }');
    assert.equal(ctx.__agyCustomCssAppliedActive, true);
  } finally {
    ctx.__agyPowertools.dispose();
  }
});

test('concurrent __agyApplyCustomCss push arriving during async i18n.pack fetch is preserved', async () => {
  let resolvePack = null;
  const { ctx, document, env } = makeHubVm({
    initialSettings: { language: 'zh-CN', enabled: true, customCssEnabled: true },
    customCss: '.live { color: red; }',
    customCssRevision: 1,
    hostHandler(req, reply, getStored, setStored) {
      if (req.method === 'settings.set') {
        const next = { ...getStored(), ...req.settings };
        setStored(next);
        reply(next);
      } else if (req.method === 'i18n.pack') {
        resolvePack = () => reply({ pack: null, custom: [] });
      } else {
        reply(getStored());
      }
    }
  });
  const id = 'agy-powertools-custom-css';
  try {
    assert.equal(document.getElementById(id)?.textContent, '.live { color: red; }');
    // Start a language change that pauses inside acceptSettings awaiting i18n.pack
    const changePromise = env().change({ language: 'en' });
    await new Promise(r => setImmediate(r));
    assert.equal(typeof resolvePack, 'function', 'acceptSettings should be awaiting i18n.pack');
    // While awaiting i18n.pack, another window / Sidecar disables custom CSS via host push
    ctx.__agyApplyCustomCss('.live { color: red; }', false, 2);
    assert.equal(document.getElementById(id), undefined);
    // Now i18n.pack resolves for the older settings.set snapshot; it must NOT re-enable the disabled CSS
    resolvePack();
    await changePromise;
    assert.equal(document.getElementById(id), undefined);
    assert.equal(ctx.__agyCustomCssAppliedActive, false);
  } finally {
    ctx.__agyPowertools.dispose();
  }
});

test('CustomCssSetting renders inline safety/recovery hint and formats AI prompt for zh-CN, zh-TW, and non-Chinese locales', async () => {
  const findNodes = (tree, pred, out = []) => {
    if (!tree || typeof tree !== 'object') return out;
    if (Array.isArray(tree)) {
      for (const item of tree) findNodes(item, pred, out);
      return out;
    }
    if (pred(tree)) out.push(tree);
    if (tree.props?.children) findNodes(tree.props.children, pred, out);
    if (tree.props?.rightElement) findNodes(tree.props.rightElement, pred, out);
    return out;
  };
  const collectText = node => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node || typeof node !== 'object') return '';
    if (Array.isArray(node)) return node.map(collectText).join('');
    return collectText(node.props?.children);
  };

  for (const [lang, expectedHintPart, expectedPromptCheck] of [
    ['zh-CN', '恢复提示', text => text.includes('请帮我通过编辑') && text.includes('custom.css')],
    ['zh-TW', '恢復提示', text => text.includes('請幫我透過編輯') && text.includes('氣泡') && text.includes('遮擋') && text.includes('約 4 秒')],
    ['en', 'Recovery tip', text => text.includes('Help me customize my Antigravity UI') && text.includes('custom.css')],
    ['de', 'Recovery tip', text => text.includes('Help me customize my Antigravity UI') && !text.includes('请帮我')]
  ]) {
    let copied = '';
    const hookMap = new Map();
    let activeKey = '';
    let hookIndex = 0;
    const React = {
      createElement(type, props, ...children) {
        return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
      },
      useState(init) {
        let slots = hookMap.get(activeKey);
        if (!slots) { slots = []; hookMap.set(activeKey, slots); }
        const idx = hookIndex++;
        if (idx >= slots.length) slots.push(typeof init === 'function' ? init() : init);
        return [slots[idx], val => { slots[idx] = typeof val === 'function' ? val(slots[idx]) : val; }];
      },
      useEffect() {},
      useMemo(fn) { return fn(); },
      useRef(init) { return { current: init }; },
      useCallback(fn) { return fn; },
      useSyncExternalStore(_sub, getSnap) { return getSnap(); }
    };
    const renderTree = (el, path = 'root') => {
      if (!el || typeof el !== 'object') return el;
      if (Array.isArray(el)) return el.map((item, i) => renderTree(item, `${path}.${i}`));
      if (typeof el.type === 'function') {
        const prevKey = activeKey;
        const prevIdx = hookIndex;
        activeKey = `${path}:${el.type.name || 'fn'}`;
        hookIndex = 0;
        try {
          return renderTree(el.type(el.props || {}), `${path}.fn`);
        } finally {
          activeKey = prevKey;
          hookIndex = prevIdx;
        }
      }
      const nextProps = { ...(el.props || {}) };
      if ('children' in nextProps) nextProps.children = renderTree(nextProps.children, `${path}.c`);
      if ('rightElement' in nextProps) nextProps.rightElement = renderTree(nextProps.rightElement, `${path}.r`);
      return { ...el, props: nextProps };
    };
    const noopComp = props => React.createElement('div', props, props?.children);
    const ctx = vm.createContext({
      React,
      B: noopComp, Uy: noopComp, XP: noopComp, UP: noopComp, TP: noopComp, VP: noopComp,
      HC: noopComp, IC: noopComp, JC: noopComp, KC: noopComp, GC: noopComp,
      dq: noopComp, k0: noopComp, Sy: noopComp, kT: noopComp, lT: noopComp, mT: noopComp, nT: noopComp, um: noopComp, HU: noopComp,
      document: {
        head: { append() {} },
        createElement: () => ({ dataset: {}, remove() {} }),
        getElementById: () => null
      },
      navigator: { clipboard: { writeText: async text => { copied = text; } } },
      __agyToZhTw: toZhTw,
      __agyI18n: {
        t: s => s,
        uiText: (zh, en, l) => l === 'en' ? en : l === 'zh-TW' ? toZhTw(zh) : l === 'zh-CN' ? zh : en
      },
      setTimeout: () => 1,
      clearTimeout() {}
    });
    vm.runInContext(readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8'), ctx);
    const panels = ctx.__agyPanels({
      adapter: { capabilities: () => ({}) },
      bindings: { Uy: noopComp, XP: noopComp, UP: noopComp, TP: noopComp, VP: noopComp, HC: noopComp, IC: noopComp, JC: noopComp, dq: noopComp, k0: noopComp },
      t: s => s,
      version: '2.19.1',
      defaults: DEFAULT_SETTINGS,
      options: () => ({ ...DEFAULT_SETTINGS, language: lang, enabled: true, customCssEnabled: true }),
      customCssText: () => '.demo { color: red; }',
      loadCustomCss: async () => ({ ok: true, css: '.demo { color: red; }', path: '/tmp/custom.css', maxBytes: CUSTOM_CSS_MAX_BYTES }),
      saveCustomCss: async css => ({ ok: true, css }),
      change: async () => {},
      subscribe: () => () => {},
      revision: () => 0,
      settingsError: () => '',
      customFontError: () => '',
      customFontNotice: () => '',
      proxyStatus: () => null,
      updateNotice: () => null,
      updateInstallState: () => null,
      state: () => null,
      dashboard: () => null,
      account: () => null,
      accounts: () => null,
      estimates: () => [],
      fxRate: () => 7
    });

    const settingsPage = renderTree(React.createElement(panels.Settings, {}));
    const hintNodes = findNodes(settingsPage, n => n.props?.['data-testid'] === 'agy-custom-css-safety-hint');
    assert.equal(hintNodes.length, 1, `${lang}: safety hint should render when Custom CSS editor is expanded`);
    const hintText = collectText(hintNodes[0]);
    assert.ok(hintText.includes(expectedHintPart), `${lang}: expected "${expectedHintPart}" in "${hintText}"`);
    assert.ok(hintText.includes('[data-agy-management-page]'), `${lang}: hint must mention [data-agy-management-page]`);
    assert.ok(hintText.includes('custom.css'), `${lang}: hint must mention custom.css`);
    assert.ok(hintText.includes('Sidecar'), `${lang}: hint must mention Sidecar`);

    const copyBtn = findNodes(settingsPage, n => n.props?.['data-testid'] === 'agy-custom-css-copy-ai-prompt')[0];
    assert.ok(copyBtn, `${lang}: Copy AI prompt button should exist`);
    copyBtn.props.onClick();
    await new Promise(r => setImmediate(r));
    assert.ok(expectedPromptCheck(copied), `${lang}: unexpected AI prompt: ${copied}`);
    panels.dispose();
  }
});

test('customCssEnabled defaults to false: zero style injection on boot, editor hidden in Settings until toggled ON, and survives portable export/import', async () => {
  const tmp = makeTempDir();
  try {
    assert.equal(DEFAULT_SETTINGS.customCssEnabled, false);
    const store = createSettingsStore(tmp.dir);
    assert.equal(store.get().customCssEnabled, false);

    // Hub with default settings (customCssEnabled: false) injects zero <style> even if customCss text is present
    const { ctx, document, env } = makeHubVm({ initialSettings: { customCssEnabled: false }, customCss: '.default-off { color: red; }', customCssRevision: 1 });
    try {
      assert.equal(document.getElementById('agy-powertools-custom-css'), undefined, 'Default OFF must not inject custom CSS <style>');
      assert.equal(ctx.__agyCustomCssAppliedActive, false);
      await env().change({ customCssEnabled: true });
      assert.equal(document.getElementById('agy-powertools-custom-css')?.textContent, '.default-off { color: red; }');
      assert.equal(ctx.__agyCustomCssAppliedActive, true);
    } finally {
      ctx.__agyPowertools.dispose();
    }

    // Settings UI hides Custom CSS editor & skips disk load while customCssEnabled is false
    let loadCalls = 0;
    const React = {
      createElement(type, props, ...children) {
        return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
      },
      useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
      useEffect(fn) { fn(); },
      useMemo(fn) { return fn(); },
      useRef(init) { return { current: init }; },
      useCallback(fn) { return fn; },
      useSyncExternalStore(_sub, getSnap) { return getSnap(); }
    };
    const renderTree = el => {
      if (!el || typeof el !== 'object') return el;
      if (Array.isArray(el)) return el.map(renderTree);
      if (typeof el.type === 'function') return renderTree(el.type(el.props || {}));
      const nextProps = { ...(el.props || {}) };
      if ('children' in nextProps) nextProps.children = renderTree(nextProps.children);
      if ('rightElement' in nextProps) nextProps.rightElement = renderTree(nextProps.rightElement);
      return { ...el, props: nextProps };
    };
    const findNodes = (tree, pred, out = []) => {
      if (!tree || typeof tree !== 'object') return out;
      if (Array.isArray(tree)) { for (const item of tree) findNodes(item, pred, out); return out; }
      if (pred(tree)) out.push(tree);
      if (tree.props?.children) findNodes(tree.props.children, pred, out);
      if (tree.props?.rightElement) findNodes(tree.props.rightElement, pred, out);
      return out;
    };
    const noopComp = props => React.createElement('div', props, props?.children);
    const panelCtx = vm.createContext({
      React,
      B: noopComp, Uy: noopComp, XP: noopComp, UP: noopComp, TP: noopComp, VP: noopComp,
      HC: noopComp, IC: noopComp, JC: noopComp, KC: noopComp, GC: noopComp,
      dq: noopComp, k0: noopComp, Sy: noopComp, kT: noopComp, lT: noopComp, mT: noopComp, nT: noopComp, um: noopComp, HU: noopComp,
      document: { head: { append() {} }, createElement: () => ({ dataset: {}, remove() {} }), getElementById: () => null },
      __agyToZhTw: toZhTw,
      __agyI18n: { t: s => s, uiText: (zh, en, l) => l === 'en' ? en : zh },
      setTimeout: () => 1, clearTimeout() {}
    });
    vm.runInContext(readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8'), panelCtx);
    const panels = panelCtx.__agyPanels({
      adapter: { capabilities: () => ({}) },
      bindings: { Uy: noopComp, XP: noopComp, UP: noopComp, TP: noopComp, VP: noopComp, HC: noopComp, IC: noopComp, JC: noopComp, dq: noopComp, k0: noopComp },
      t: s => s, version: '2.19.1', defaults: DEFAULT_SETTINGS,
      options: () => ({ ...DEFAULT_SETTINGS, language: 'zh-CN', enabled: true }),
      customCssText: () => '.saved { color: red; }',
      loadCustomCss: async () => { loadCalls += 1; return { ok: true, css: '.saved { color: red; }' }; },
      saveCustomCss: async css => ({ ok: true, css }),
      change: async () => {}, subscribe: () => () => {}, revision: () => 0,
      settingsError: () => '', customFontError: () => '', customFontNotice: () => '',
      proxyStatus: () => null, updateNotice: () => null, updateInstallState: () => null,
      state: () => null, dashboard: () => null, account: () => null, accounts: () => null, estimates: () => [], fxRate: () => 7
    });
    try {
      const settingsTree = renderTree(React.createElement(panels.Settings, {}));
      assert.equal(findNodes(settingsTree, n => n.props?.['data-testid'] === 'agy-setting-customCssEnabled')[0]?.props?.checked, false);
      assert.equal(findNodes(settingsTree, n => n.props?.['data-testid'] === 'agy-setting-row-customCssEditor').length, 0, 'Editor must be hidden when customCssEnabled is false');
      assert.equal(findNodes(settingsTree, n => n.props?.['data-testid'] === 'agy-custom-css-toggle-editor').length, 0, 'Edit toggle button must be hidden when customCssEnabled is false');
      assert.equal(loadCalls, 0, 'Settings mount must not read custom.css from disk when customCssEnabled is false');
    } finally {
      panels.dispose();
    }

    store.set({ customCssEnabled: true });
    assert.equal(store.get().customCssEnabled, true);
    const exportedTrue = exportSettingsPayload(store.get(), { pluginVersion: '2.19.1' });
    assert.equal(exportedTrue.settings.customCssEnabled, true);
    assert.equal(sanitizeImportedSettings(JSON.stringify(exportedTrue)).patch.customCssEnabled, true);

    store.set({ customCssEnabled: false });
    assert.equal(store.get().customCssEnabled, false);
    const exportedFalse = exportSettingsPayload(store.get(), { pluginVersion: '2.19.1' });
    assert.equal(exportedFalse.settings.customCssEnabled, false);
    assert.equal(sanitizeImportedSettings(JSON.stringify(exportedFalse)).patch.customCssEnabled, false);
  } finally {
    tmp.clean();
  }
});

test('nativeSource and swarmI18nSource skip custom.css when default off and embed when enabled', () => {
  const tmp = makeTempDir();
  try {
    const css = '.agy-row-actions [data-testid="conversation-archive-button"]{display:none!important;}';
    saveCustomCss(tmp.dir, css);

    // Default off: zero custom CSS embedded in Hub or Swarm
    const hubDefault = nativeSource('https://127.0.0.1:1088', [], { dataDir: tmp.dir });
    assert.ok(hubDefault.includes('globalThis.__agyCustomCss="";'));
    const swarmDefault = swarmI18nSource(undefined, { dataDir: tmp.dir });
    assert.ok(swarmDefault.includes('let active = false;'));
    assert.ok(swarmDefault.includes('applyCss("");'));

    // Enabled: embeds custom.css cleanly
    const hubActive = nativeSource('https://127.0.0.1:1088', [], {
      dataDir: tmp.dir,
      settingsObj: { ...DEFAULT_SETTINGS, enabled: true, customCssEnabled: true }
    });
    assert.ok(hubActive.includes(`globalThis.__agyCustomCss=${JSON.stringify(css)};`));

    const swarmActive = swarmI18nSource({ enabled: true, customCssEnabled: true, language: 'zh-CN' }, { dataDir: tmp.dir });
    assert.ok(swarmActive.includes("const styleId = 'agy-powertools-custom-css';"));
    assert.ok(swarmActive.includes('let active = true;'));
    assert.ok(swarmActive.includes(`applyCss(${JSON.stringify(css)});`));

    const swarmPaused = swarmI18nSource({ enabled: true, customCssEnabled: false, language: 'zh-CN' }, { dataDir: tmp.dir });
    assert.ok(swarmPaused.includes('let active = false;'));
    assert.ok(swarmPaused.includes('applyCss("");'));
  } finally {
    tmp.clean();
  }
});

test('native-host customCss.get/set RPCs work even when disabled and hot-reload disk edits to Hub and Swarm', async () => {
  const tmp = makeTempDir();
  const portFile = join(tmp.dir, 'DevToolsActivePort');
  writeFileSync(portFile, '9222\n/devtools/browser/test\n', 'utf8');

  const hubEvals = [];
  const swarmEvals = [];
  let bindingHandler = null;
  let hubCssState = { cssReady: true, cssRev: 0, cssActive: false };
  const origFetch = globalThis.fetch;

  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ([
      {
        id: 'hub-1',
        type: 'page',
        title: 'Antigravity',
        url: 'https://127.0.0.1:1088/c/test',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/hub-1'
      },
      {
        id: 'swarm-1',
        type: 'iframe',
        title: 'Swarm',
        url: 'plugin://swarm--swarm_board-abc/index.html',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/swarm-1'
      }
    ])
  });

  const makeMockClient = (url, evalLog) => {
    const listeners = new Set();
    return {
      socket: {
        addEventListener() {},
        close() {}
      },
      onEvent(fn) {
        listeners.add(fn);
        if (url.endsWith('/hub-1')) bindingHandler = fn;
      },
      async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
        if (method === 'Runtime.evaluate' && params?.expression?.includes('navigator.userAgent')) return { result: { value: { isHub: true } } };
        if (method === 'Runtime.evaluate') {
          evalLog.push(params.expression);
          if (params.expression.includes('ready:Boolean(globalThis.__agyLocalization)')) {
            return { result: { value: { ready: true, lang: 'zh-CN', cssRev: 0 } } };
          }
          if (params.expression.includes('__agyPowertoolsPending')) {
            return { result: { value: hubCssState } };
          }
          return { result: { value: true } };
        }
        return {};
      }
    };
  };

  let host = null;
  try {
    const store = createSettingsStore(tmp.dir);
    store.set({ enabled: false, customCssEnabled: true });

    host = startNativeIntegration({
      portFile,
      dataDir: tmp.dir,
      onStatus() {},
      parseSessionData: () => ({}),
      discover: async () => [],
      connect: async url => makeMockClient(url, url.endsWith('/hub-1') ? hubEvals : swarmEvals)
    });

    await host.ready;
    assert.ok(bindingHandler, 'Hub binding event handler should be attached');

    // Register main execution context
    await bindingHandler({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 1, origin: 'https://127.0.0.1:1088', auxData: { isDefault: true, frameId: 'main-frame' } } }
    });

    const invokeRpc = async (id, payload) => {
      const before = hubEvals.length;
      await bindingHandler({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agyPowertoolsHost',
          executionContextId: 1,
          payload: JSON.stringify({ id, ...payload })
        }
      });
      const replyExpr = hubEvals.slice(before).find(e => e.includes(`__agyPowertoolsReceive?.(${id},`) || e.includes(`__agyPowertoolsReceive(${id},`));
      assert.ok(replyExpr, `Expected reply for RPC ${id}`);
      const m = replyExpr.match(/__agyPowertoolsReceive(?:\?\.)?\(\d+,([\s\S]+)\)$/);
      return JSON.parse(m[1]);
    };

    // 1. Even with Powertools disabled, customCss.get and customCss.set work so users can recover from broken CSS
    const initReply = await invokeRpc(1, { method: 'customCss.get' });
    assert.equal(initReply.ok, true);
    assert.equal(initReply.css, '');
    assert.equal(initReply.path, join(tmp.dir, 'custom.css'));
    assert.equal(initReply.revision, 0);

    const rule1 = '.agy-row-actions [data-testid="conversation-archive-button"]{display:none!important;}';
    const setReply = await invokeRpc(2, { method: 'customCss.set', css: rule1 });
    assert.equal(setReply.ok, true);
    assert.equal(setReply.css, rule1);
    assert.equal(setReply.revision, 1);
    assert.equal(readFileSync(join(tmp.dir, 'custom.css'), 'utf8'), rule1);
    assert.ok(hubEvals.some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule1))));
    assert.ok(swarmEvals.some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule1))));

    for (const [index, css] of [undefined, null, 123, {}, false].entries()) {
      const invalid = await invokeRpc(10 + index, { method: 'customCss.set', css });
      assert.equal(invalid.error, 'ข้อมูล Custom CSS ต้องเป็นข้อความ');
      assert.equal(readFileSync(join(tmp.dir, 'custom.css'), 'utf8'), rule1);
    }

    const missedBroadcast = hubEvals.length;
    await host.check();
    assert.ok(hubEvals.slice(missedBroadcast).includes('globalThis.__agyApplyCustomCss?.("",false,1);'));
    hubCssState = { cssReady: true, cssRev: 1, cssActive: true };
    const wrongActive = hubEvals.length;
    await host.check();
    assert.ok(hubEvals.slice(wrongActive).includes('globalThis.__agyApplyCustomCss?.("",false,1);'));
    hubCssState = { cssReady: true, cssRev: 1, cssActive: false };

    // 2. While disabled (enabled: false or customCssEnabled: false), disk edits do NOT trigger 4s poll broadcasts
    const ruleOff = '.ignored-while-off { color: purple; }\n';
    writeFileSync(join(tmp.dir, 'custom.css'), ruleOff, 'utf8');
    const offHubBefore = hubEvals.length;
    const offSwarmBefore = swarmEvals.length;
    await host.check();
    assert.equal(hubEvals.slice(offHubBefore).some(e => e.includes(JSON.stringify(ruleOff))), false, 'Disabled state must skip 4s custom.css disk polling');
    assert.equal(swarmEvals.slice(offSwarmBefore).some(e => e.includes(JSON.stringify(ruleOff))), false);

    // 3. Enabling Powertools + customCssEnabled immediately applies current disk CSS and enables 4s hot-reload polling
    const enableHubBefore = hubEvals.length;
    const enableSwarmBefore = swarmEvals.length;
    await invokeRpc(30, { method: 'settings.set', settings: { enabled: true, customCssEnabled: true } });
    assert.ok(hubEvals.slice(enableHubBefore).some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(ruleOff)) && e.includes(',true,')));
    assert.ok(swarmEvals.slice(enableSwarmBefore).some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(ruleOff)) && e.includes(',true,')));
    hubCssState = { cssReady: true, cssRev: 2, cssActive: true };

    // External file modification on disk triggers hot-reload broadcast on next poll when enabled
    const rule2 = '.surface-composer-card { border-radius: 16px !important; }\n';
    writeFileSync(join(tmp.dir, 'custom.css'), rule2, 'utf8');
    const prevHubCount = hubEvals.length;
    const prevSwarmCount = swarmEvals.length;
    await host.check();
    assert.ok(hubEvals.slice(prevHubCount).some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule2)) && e.includes(',true,')));
    assert.ok(swarmEvals.slice(prevSwarmCount).some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule2)) && e.includes(',true,')));
  } finally {
    globalThis.fetch = origFetch;
    await host?.();
    tmp.clean();
  }
});

test('docs/CUSTOM_CSS_AGENT.md exists, documents stable selectors and recovery, and excludes forbidden middle dots', () => {
  const docPath = resolve('docs/CUSTOM_CSS_AGENT.md');
  assert.equal(existsSync(docPath), true);
  const text = readFileSync(docPath, 'utf8');
  assert.ok(text.includes('custom.css'));
  assert.ok(text.includes('conversation-archive-button'));
  assert.ok(text.includes('[data-agy-management-page]'));
  assert.ok(text.includes('256 KB'));
  assert.doesNotMatch(text, /[\u00b7\u2022\u2027\u30fb]/);
});
