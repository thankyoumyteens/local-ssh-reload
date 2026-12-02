'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function harness({ code = 'Unavailable', dirty = false, attempts = [], hang = false, dialogStyle = 'native', updateFails = false, enabled = true, hidePanelOnReconnect = true, remoteName = 'ssh-remote', stalled = false, reconnecting = false, identified = true, debugging = false } = {}) {
  const jobs = [];
  const commands = new Map();
  const calls = [];
  const records = [];
  const updates = [];
  const warnings = [];
  const subscriptions = [];
  let probes = 0;
  let release;
  const uri = { scheme: 'vscode-remote', authority: 'ssh-remote+test', toString: () => 'test-uri' };
  const noop = () => {};
  const disposable = () => ({ dispose: noop });
  const vscode = {
    extensions: { getExtension: () => undefined },
    env: { remoteName }, ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 },
    window: {
      showWarningMessage: async message => { warnings.push(message); },
      createOutputChannel: () => ({ appendLine: noop, show: noop, dispose: noop }),
      createStatusBarItem: () => ({ show: noop, hide: noop, dispose: noop }),
      tabGroups: { all: [] }
    },
    workspace: {
      workspaceFolders: [{ uri }], textDocuments: [{ isDirty: dirty }],
      getConfiguration: section => ({
        get: (key, value) => section === 'window' && key === 'dialogStyle' ? dialogStyle
          : key === 'enabled' ? enabled
          : key === 'hidePanelOnReconnect' ? hidePanelOnReconnect : value,
        update: async (key, value, target) => {
          updates.push({ section, key, value, target });
          if (updateFails) throw new Error('settings are read-only');
          dialogStyle = value;
        }
      }),
      onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      fs: { stat: () => {
        probes++;
        if (hang) return new Promise(resolve => { release = resolve; });
        return code ? Promise.reject({ code }) : Promise.resolve({});
      } }
    },
    debug: { activeDebugSession: debugging ? { id: 'debug-session' } : undefined,
      onDidStartDebugSession: disposable, onDidTerminateDebugSession: disposable },
    commands: {
      registerCommand: (name, fn) => { commands.set(name, fn); return disposable(); },
      executeCommand: async name => { calls.push(name); }
    }
  };
  const context = { subscriptions, logUri: { fsPath: '/unused/test-logs' }, workspaceState: {
    get: () => attempts,
    update: async (_key, value) => { attempts = value; }
  } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8'), {
    module, require: name => {
      if (name === 'vscode') return vscode;
      if (name === 'node:path') return path;
      if (name === './tunnel') return { TunnelRecovery: class {
        reset() { stalled = false; }
        async state() { return { stalled, reconnecting: stalled || reconnecting }; }
        async stalled() { return stalled; }
        async candidate() { return identified ? { pid: 42 } : undefined; }
        async stop(_candidate, allowed) {
          if (!allowed()) return false;
          calls.push('stopTunnel');
          return true;
        }
      } };
      if (name === './logger') return {
        errorDetails: require('../logger').errorDetails,
        Logger: class {
          configure() {}
          log(level, event, details) { records.push({ level, event, ...details }); }
          async flush() {}
        }
      };
      return require('../policy');
    },
    setTimeout: (fn, ms) => { const job = { fn, ms }; jobs.push(job); return job; },
    clearTimeout: job => { const i = jobs.indexOf(job); if (i >= 0) jobs.splice(i, 1); },
    Date, Promise
  });
  module.exports.activate(context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return {
    calls, commands, settle, records, updates, warnings,
    setCode(value) { code = value; },
    get probes() { return probes; },
    get attempts() { return attempts; },
    release: () => release?.({}),
    async next(ms = 5000) {
      await settle();
      const i = jobs.findIndex(job => job.ms === ms);
      assert.ok(i >= 0, `no ${ms}ms timer`);
      const [job] = jobs.splice(i, 1);
      job.fn();
      await settle();
    },
    dispose() { subscriptions.forEach(s => s.dispose()); }
  };
}

test('failed connection reloads once and persists limit before command', async () => {
  const h = harness();
  await h.next(); await h.next();
  assert.deepEqual(h.calls, ['workbench.action.reloadWindow']);
  assert.equal(h.attempts.length, 1);
  assert.ok(h.records.some(r => r.event === 'probe.rejected' && r.error.code === 'Unavailable'));
  assert.ok(h.records.some(r => r.event === 'reload.decision' && r.reason === 'reload'));
  assert.ok(h.records.some(r => r.event === 'reload.executing'));
  await h.next();
  assert.equal(h.calls.length, 1);
  h.dispose();
});
test('dirty editors, healthy connection and unrelated errors never reload', async () => {
  for (const options of [{ dirty: true }, { code: null }, { code: 'NoPermissions' }]) {
    const h = harness(options);
    await h.next(); await h.next(); await h.next();
    assert.ok(!h.calls.includes('workbench.action.reloadWindow'));
    h.dispose();
  }
});
test('pause prevents recovery actions', async () => {
  const h = harness();
  await h.settle();
  h.commands.get('localSshReload.pause')();
  await h.next(); await h.next();
  assert.deepEqual(h.calls, []);
  h.dispose();
});
test('stalled Extension Host recovers even when filesystem probes would succeed', async () => {
  const h = harness({ code: null, stalled: true });
  await h.next(); await h.next();
  assert.equal(h.probes, 0);
  assert.deepEqual(h.calls, ['stopTunnel', 'workbench.action.reloadWindow']);
  assert.equal(h.attempts.length, 1);
  await h.next();
  assert.equal(h.calls.length, 2);
  h.dispose();
});
test('Extension Host reconnect grace prevents ordinary probe timeouts from reloading early', async () => {
  const h = harness({ reconnecting: true, hang: true });
  await h.next(); await h.next(); await h.next();
  assert.equal(h.probes, 0);
  assert.deepEqual(h.calls, []);
  assert.ok(h.records.some(r => r.message === 'Waiting for Extension Host to reconnect'));
  h.dispose();
});
test('stalled tunnel recovery respects dirty editors, retry caps and process identification', async () => {
  const now = Date.now();
  for (const options of [
    { dirty: true }, { debugging: true }, { identified: false },
    { attempts: [now - 180000, now - 120000, now - 61000] }
  ]) {
    const h = harness({ code: null, stalled: true, ...options });
    await h.next(); await h.next(); await h.next();
    assert.deepEqual(h.calls, []);
    h.dispose();
  }
});
test('hides the panel once on startup and once per recovered disconnection', async () => {
  const h = harness({ code: null });
  await h.settle();
  assert.deepEqual(h.calls, ['workbench.action.closePanel']);
  await h.next();
  assert.equal(h.calls.length, 1);
  h.setCode('Unavailable');
  await h.next();
  h.setCode('NoPermissions');
  await h.next();
  assert.equal(h.calls.length, 1);
  h.setCode(null);
  await h.next();
  assert.deepEqual(h.calls, ['workbench.action.closePanel', 'workbench.action.closePanel']);
  await h.next();
  assert.equal(h.calls.length, 2);
  h.dispose();
});
test('panel hiding can be disabled without disabling the connection watcher', async () => {
  const h = harness({ code: null, hidePanelOnReconnect: false });
  await h.next();
  h.setCode('Unavailable');
  await h.next();
  h.setCode(null);
  await h.next();
  assert.deepEqual(h.calls, []);
  assert.ok(h.records.some(r => r.event === 'health.result' && r.result === 'healthy'));
  h.dispose();
});
test('a continuously hung probe triggers reload only after three timeouts', async () => {
  const h = harness({ hang: true });
  await h.next(10000);
  await h.next();
  await h.next(10000);
  assert.deepEqual(h.calls, []);
  await h.next();
  await h.next(10000);
  assert.equal(h.probes, 1);
  assert.equal(h.records.filter(r => r.event === 'probe.timeout').length, 3);
  assert.deepEqual(h.calls, ['workbench.action.reloadWindow']);
  assert.equal(h.attempts.length, 1);
  h.dispose();
});
test('a hung probe that recovers before the third timeout does not reload', async () => {
  const h = harness({ hang: true });
  await h.next(10000);
  await h.next();
  await h.next(10000);
  await h.next();
  h.release();
  await h.settle();
  assert.equal(h.probes, 1);
  assert.ok(h.records.some(r => r.event === 'health.result' && r.result === 'healthy'));
  assert.deepEqual(h.calls, ['workbench.action.closePanel']);
  h.dispose();
});
test('pause discards an in-flight probe timeout', async () => {
  const h = harness({ hang: true });
  await h.next(10000);
  await h.next();
  await h.next(10000);
  await h.next();
  h.commands.get('localSshReload.pause')();
  await h.next(10000);
  assert.deepEqual(h.calls, []);
  assert.ok(h.records.some(r => r.event === 'tick.discarded'));
  h.dispose();
});
test('three persisted recent attempts prevent reload after activation', async () => {
  const now = Date.now();
  const h = harness({ attempts: [now - 180000, now - 120000, now - 61000] });
  await h.next(); await h.next();
  assert.deepEqual(h.calls, []);
  h.dispose();
});


test('sets native dialogs to custom in local user settings on activation', async () => {
  const h = harness();
  await h.settle();
  assert.deepEqual(h.updates, [{ section: 'window', key: 'dialogStyle', value: 'custom', target: 1 }]);
  assert.ok(h.records.some(r => r.event === 'dialog.setup.updated' && r.effective === 'custom'));
  assert.deepEqual(h.calls, []); // No reload solely for changing the setting.
  h.dispose();
});
test('already custom, disabled and non-SSH windows do not write settings', async () => {
  for (const options of [{ dialogStyle: 'custom' }, { enabled: false }, { remoteName: undefined }, { remoteName: 'wsl' }]) {
    // Explicitly use a local remoteName value: undefined falls back to the harness default.
    const h = harness(options.remoteName === undefined && 'remoteName' in options ? { remoteName: null } : options);
    await h.settle();
    assert.deepEqual(h.updates, []);
    h.dispose();
  }
});
test('settings write failure warns with error details and does not stop recovery', async () => {
  const h = harness({ updateFails: true });
  await h.next(); await h.next();
  assert.equal(h.warnings.length, 1);
  assert.ok(h.records.some(r => r.event === 'dialog.setup.failed' && r.error.message.includes('read-only')));
  assert.deepEqual(h.calls, ['workbench.action.reloadWindow']);
  h.dispose();
});
