'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TunnelRecovery, connectionState, forwardingPort, findTunnel } = require('../tunnel');

const since = new Date('2026-12-02T21:00:00').getTime();
const now = since + 120000;
const failure = '2026-12-02 21:00:10.000 [info] [remote-connection][ExtensionHost][abc][reconnect] starting reconnecting loop.';
const success = '2026-12-02 21:01:55.000 [info] [remote-connection][ExtensionHost][abc][reconnect] reconnected!';
test('continuous Extension Host timeout is detected after 90 seconds', () => {
  assert.equal(connectionState(failure, since, since + 99000).stalled, false);
  assert.equal(connectionState(failure, since, now).stalled, true);
  assert.equal(connectionState(failure + '\n' + success, since, now).stalled, false);
});
test('old sessions, management failures and a different recovered connection do not trigger', () => {
  assert.equal(connectionState(failure, now, now).stalled, false);
  assert.equal(connectionState(failure.replace('ExtensionHost', 'Management   '), since, now).stalled, false);
  assert.equal(connectionState(failure + '\n' + success.replace('[abc]', '[def]'), since, now).stalled, false);
});
test('SSH resolver waits also detect a stalled tunnel and successful resolution clears them', () => {
  const waiting = '2026-12-02 21:01:50.000 [info] [LocalProcess0][resolveAuthority(ssh-remote,1)][110000ms] waiting...';
  const ready = '2026-12-02 21:01:55.000 [info] resolveAuthority(ssh-remote) returned Managed(1) after 115000 ms';
  assert.equal(connectionState(waiting, since, now).stalled, true);
  assert.equal(connectionState(waiting + '\n' + ready, since, now).stalled, false);
});
const forwarding = 'Starting forwarding server. local port 61149 -> socksPort 64874 -> remotePort 46211';
const resolved = 'Resolved "ssh-remote+aws_us" to "port 61149"';
test('tunnel port requires a matching resolved authority and forwarding server', () => {
  assert.equal(forwardingPort(forwarding + '\n' + resolved, 'ssh-remote+aws_us'), 64874);
  assert.equal(forwardingPort(forwarding + '\n' + resolved, 'ssh-remote+other'), undefined);
  assert.equal(forwardingPort(resolved, 'ssh-remote+aws_us'), undefined);
  assert.equal(forwardingPort(forwarding + '\n' + resolved.replace('61149', '61150'), 'ssh-remote+aws_us'), undefined);
  assert.equal(forwardingPort(forwarding + '\n' + resolved + '\n' + forwarding.replace('64874', '64875'), 'ssh-remote+aws_us'), undefined);
});
const localServer = '/extensions/ms-vscode-remote.remote-ssh-0.128.0/out/localServer.js';
const helper = '74821 1 /Applications/CodeHelper ' + localServer + ' ' + JSON.stringify({
  sshCommand: 'ssh', sshArgs: ['-v', '-T', '-D', '64874', '-o', 'ConnectTimeout=15', 'aws_us', 'bash']
});
const child = '74840 74821 ssh -v -T -D 64874 -o ConnectTimeout=15 aws_us bash';
test('only the exact child of the matching Remote-SSH helper is selected', () => {
  assert.equal(findTunnel(helper + '\n' + child, 64874, 'aws_us', localServer).pid, 74840);
  for (const [text, port, host] of [
    [child, 64874, 'aws_us'], [helper + '\n' + child, 64875, 'aws_us'],
    [helper + '\n' + child, 64874, 'other'],
    [helper + '\n' + child.replace('74821 ssh', '99999 ssh'), 64874, 'aws_us'],
    [helper + '\n' + child.replace('bash', 'bash --other'), 64874, 'aws_us'],
    [helper + '\n' + child + '\n' + child.replace('74840', '74841'), 64874, 'aws_us']
  ]) assert.equal(findTunnel(text, port, host, localServer), undefined);
});
test('signal is sent only after process identity, stalled connection and permission are rechecked', async () => {
  const candidate = findTunnel(helper + '\n' + child, 64874, 'aws_us', localServer);
  for (const [snapshot, stalled, allowed, expected] of [
    [helper + '\n' + child, true, true, true],
    [helper + '\n' + child.replace('bash', 'another-command'), true, true, false],
    [helper.replace('CodeHelper', 'other-process') + '\n' + child, true, true, false],
    [helper + '\n' + child, false, true, false],
    [helper + '\n' + child, true, false, false]
  ]) {
    const signals = [];
    const recovery = new TunnelRecovery('/logs/window1/exthost/extension', localServer, { log() {} }, {
      execute: async () => ({ stdout: snapshot }),
      signal: (...args) => signals.push(args)
    });
    recovery.stalled = async () => stalled;
    assert.equal(await recovery.stop(candidate, () => allowed), expected);
    assert.deepEqual(signals, expected ? [[74840, 'SIGTERM']] : []);
  }
});
