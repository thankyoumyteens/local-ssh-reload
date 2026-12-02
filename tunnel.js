'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const MAX_BYTES = 256 * 1024;
const STALL_MS = 90000;

async function tail(file) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - MAX_BYTES);
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    return start ? text.slice(text.indexOf('\n') + 1) : text;
  } finally { await handle.close(); }
}

// Use renderer events from this activation only. Old sessions can contain unresolved failures.
function connectionState(text, since, now) {
  let failure;
  let connection;
  let resolvingSince;
  for (const line of text.split('\n')) {
    const timestamp = line.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})/);
    if (!timestamp) continue;
    const time = new Date(timestamp[1].replace(' ', 'T')).getTime();
    if (time < since || time > now) continue;
    const waiting = line.match(/resolveAuthority\(ssh-remote,\d+\)\]\[(\d+)ms\] waiting/);
    if (waiting) resolvingSince = Math.max(since, time - Number(waiting[1]));
    if (/resolveAuthority\(ssh-remote\) returned/.test(line)) resolvingSince = undefined;
    const event = line.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}).*\[remote-connection\]\[ExtensionHost\]\[([^\]]+)\]\[reconnect\](.*)$/);
    if (!event) continue;
    if (connection !== event[2]) { connection = event[2]; failure = undefined; }
    if (event[3].includes('reconnected!')) failure = undefined;
    else if (/timeout|timed out|starting reconnecting loop|give up now/.test(event[3])) failure ??= time;
  }
  const stalled = (failure !== undefined && now - failure >= STALL_MS) ||
    (resolvingSince !== undefined && now - resolvingSince >= STALL_MS);
  return { stalled, reconnecting: failure !== undefined || resolvingSince !== undefined, failure, connection };
}

function forwardingPort(text, authority) {
  let socksPort;
  let localPort;
  let matched;
  for (const line of text.split('\n')) {
    const forwarding = line.match(/Starting forwarding server\. local port (\d+) -> socksPort (\d+) -> remotePort \d+/);
    if (forwarding) {
      localPort = forwarding[1]; socksPort = Number(forwarding[2]); matched = undefined;
    }
    const resolved = line.match(/Resolved "([^"]+)" to "port (\d+)"/);
    if (resolved) matched = resolved[1] === authority && resolved[2] === localPort ? socksPort : undefined;
  }
  return matched;
}

function processes(text) {
  return text.split('\n').flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : [];
  });
}

function findTunnel(text, port, host, localServerPath) {
  const rows = processes(text);
  const matches = [];
  for (const helper of rows) {
    const marker = localServerPath + ' ';
    const offset = helper.command.indexOf(marker);
    if (offset < 0) continue;
    let data;
    try { data = JSON.parse(helper.command.slice(offset + marker.length)); }
    catch { continue; }
    const args = data.sshArgs;
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string' && !/\s/.test(arg))) continue;
    const index = args.indexOf('-D');
    if (index < 0 || args[index + 1] !== String(port) || args.at(-2) !== host || !args.includes('-T')) continue;
    if (typeof data.sshCommand !== 'string' || path.basename(data.sshCommand) !== 'ssh') continue;
    const command = [data.sshCommand, ...args].join(' ');
    for (const child of rows) {
      if (child.parent === helper.pid && child.command === command) matches.push({ ...child, helper });
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

class TunnelRecovery {
  constructor(logDir, localServerPath, logger, { execute = run, signal = process.kill } = {}) {
    this.windowDir = path.resolve(logDir, '../..');
    this.localServerPath = localServerPath;
    this.logger = logger;
    this.execute = execute;
    this.signal = signal;
    this.since = Date.now();
  }

  reset() { this.since = Date.now(); }

  async state() {
    if (!this.localServerPath || !['darwin', 'linux'].includes(process.platform)) return {};
    try {
      return connectionState(await tail(path.join(this.windowDir, 'renderer.log')), this.since, Date.now());
    } catch (err) {
      this.logger.log('debug', 'tunnel.monitor.unavailable', { code: err.code });
      return {};
    }
  }

  async stalled() { return (await this.state()).stalled === true; }

  async candidate(authority) {
    // Remote-SSH encodes some aliases as JSON in hex. Read the alias only, never SSH config.
    const encoded = authority.slice('ssh-remote+'.length);
    let host = encoded;
    if (/^[0-9a-f]+$/i.test(encoded)) {
      try { host = JSON.parse(Buffer.from(encoded, 'hex').toString('utf8')).hostName; }
      catch { /* Plain aliases can also contain only hexadecimal letters. */ }
    }
    if (typeof host !== 'string' || !host || /\s/.test(host)) return undefined;
    const root = path.join(this.windowDir, 'exthost');
    const directories = (await fs.readdir(root)).filter(name => name.startsWith('output_logging_')).sort().reverse();
    let port;
    // Select the latest Remote-SSH log, never fall back to a previous connection's port.
    for (const directory of directories) {
      const folder = path.join(root, directory);
      const file = (await fs.readdir(folder)).find(name => /^\d+-Remote - SSH\.log$/.test(name));
      if (!file) continue;
      port = forwardingPort(await tail(path.join(folder, file)), authority);
      break;
    }
    if (!port) return undefined;
    const { stdout } = await this.execute('/bin/ps', ['-axo', 'pid=,ppid=,command='], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
    return findTunnel(stdout, port, host, this.localServerPath);
  }

  async stop(candidate, allowed) {
    // Recheck PID, parent and full command immediately before signalling. No process-name kills.
    const { stdout } = await this.execute('/bin/ps', ['-p', `${candidate.pid},${candidate.helper.pid}`, '-o', 'pid=,ppid=,command='], { timeout: 2000, maxBuffer: 65536 });
    const rows = processes(stdout);
    const same = expected => rows.some(row => row.pid === expected.pid && row.parent === expected.parent && row.command === expected.command);
    if (!same(candidate) || !same(candidate.helper) || !await this.stalled() || !allowed()) return false;
    this.signal(candidate.pid, 'SIGTERM');
    this.logger.log('warn', 'tunnel.stopped', { pid: candidate.pid });
    return true;
  }
}

module.exports = { TunnelRecovery, connectionState, forwardingPort, findTunnel };
