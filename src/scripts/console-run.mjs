#!/usr/bin/env node
/**
 * console-run.mjs -- run a long-lived local service in THIS console window and
 * offer an in-place restart after it stops.
 *
 * Why this exists
 * ---------------
 * The old launchers started the service in a separate minimized window
 * ("start /min cmd /k node serve.mjs ...") and the build window exited. That
 * left two windows, and "stop the service, change something, start again"
 * meant hunting for the hidden window (or double-clicking the .cmd again).
 *
 * This supervisor is started in the foreground by the .cmd like this:
 *
 *     node console-run.mjs [options] -- <service command> [args...]
 *
 * The .cmd waits for it, so the console window, the supervisor and the service
 * all live in the same window. Ctrl+C is delivered to both the supervisor and
 * the service; the supervisor keeps running (SIGINT handler) and, once the
 * service has exited, shows a small menu:
 *
 *     Enter -> restart the service in this same window
 *     Q     -> quit and close the window (Ctrl+C at the menu also quits)
 *
 * Note about cmd.exe: because the batch file is still waiting, Ctrl+C also
 * makes cmd.exe ask "Terminate batch job (Y/N)?". Answering N keeps the
 * supervisor (and its restart menu) alive; answering Y closes the batch but the
 * supervisor stays attached to the console, so the menu still works. There is
 * no way to suppress that prompt without breaking Ctrl+C delivery.
 *
 * Usage
 * -----
 *   node console-run.mjs [options] -- <command> [args...]
 *
 * Options
 *   --title <text>   console title while running; " [stopped]" is appended at the menu
 *   --label <text>   service name used in messages (default: basename of <command>)
 *   --url <url>      poll until it answers HTTP 200, then open it in the browser once
 *   --wait <ms>      readiness timeout for --url (default 15000)
 *   --cwd <dir>      working directory for the service (default: current directory)
 *   --log <file>     append service stdout/stderr to <file> instead of the console
 *   --tail <n>       with --log: print the last n log lines when the service exits (default 15)
 *   --no-open        do not open a browser even when --url is ready
 *   --no-restart     one-shot mode: exit instead of showing the restart menu
 *
 * Notes
 *   - Messages are ASCII only on purpose: some launchers run in the default
 *     (non-UTF-8) console codepage.
 *   - Ctrl+C is delivered to every process attached to the console, so the
 *     service gets it too; this process keeps running because it has a SIGINT
 *     handler. If the service ignores Ctrl+C, a second Ctrl+C force-kills it.
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const out = (line = '') => process.stdout.write(line + '\n');
const stamp = () => new Date().toTimeString().slice(0, 8);

function usage(msg) {
  if (msg) out('[error] ' + msg);
  out('usage: node console-run.mjs [options] -- <command> [args...]');
  out('options: --title <text> --label <text> --url <url> --wait <ms> --cwd <dir>');
  out('         --log <file> --tail <n> --no-open --no-restart');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    title: '',
    label: '',
    url: '',
    waitMs: 15000,
    cwd: '',
    log: '',
    tail: 15,
    open: true,
    restart: true,
    cmd: '',
    args: [],
  };
  let i = 0;
  const readValue = (name) => {
    if (i + 1 >= argv.length) usage('missing value for ' + name);
    return argv[++i];
  };
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      opts.cmd = argv[i + 1] ?? '';
      opts.args = argv.slice(i + 2);
      return opts;
    }
    if (a === '--no-open') { opts.open = false; continue; }
    if (a === '--no-restart') { opts.restart = false; continue; }
    if (!a.startsWith('--')) { opts.cmd = a; opts.args = argv.slice(i + 1); return opts; }
    switch (a) {
      case '--title': opts.title = readValue(a); break;
      case '--label': opts.label = readValue(a); break;
      case '--url': opts.url = readValue(a); break;
      case '--wait': opts.waitMs = Number(readValue(a)); break;
      case '--cwd': opts.cwd = readValue(a); break;
      case '--log': opts.log = readValue(a); break;
      case '--tail': opts.tail = Number(readValue(a)); break;
      default: usage('unknown option ' + a);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.cmd) usage('missing service command after --');
if (!Number.isFinite(opts.waitMs) || opts.waitMs <= 0) usage('--wait must be a positive number of milliseconds');
if (!Number.isFinite(opts.tail) || opts.tail < 0) usage('--tail must be a non-negative number');

const serviceName = opts.label || basename(opts.cmd).replace(/\.exe$/i, '') || 'service';
const baseTitle = opts.title || (serviceName + ' (console-run)');

let child = null;
let state = 'idle'; // idle | running | menu | quitting
let stopping = false;
let forceStop = false;
let opened = false;
let restartNo = 0;
let logFd = null;
let pollToken = 0;
let menuRl = null;

function setTitle(suffix = '') {
  try {
    process.title = baseTitle + suffix;
  } catch {
    /* title is cosmetic */
  }
}

function closeLogFd() {
  if (logFd === null) return;
  try { closeSync(logFd); } catch { /* ignore */ }
  logFd = null;
}

function printTail() {
  if (!opts.log || !opts.tail) return;
  try {
    const lines = readFileSync(opts.log, 'utf8').split(/\r?\n/).filter((l) => l.length > 0).slice(-opts.tail);
    out('[log] last ' + lines.length + ' line(s) of ' + opts.log);
    for (const line of lines) out('  ' + line.replace(/[^\x20-\x7e]/g, '?'));
  } catch (e) {
    out('[warn] cannot read ' + opts.log + ': ' + e.message);
  }
}

function openBrowser(url) {
  out('[browser] ' + url);
  const launcher = process.platform === 'win32'
    ? ['cmd.exe', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    const c = spawn(launcher[0], launcher[1], { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', (e) => out('[warn] could not open browser: ' + e.message));
    c.unref();
  } catch (e) {
    out('[warn] could not open browser: ' + e.message);
  }
}

async function pollReady(token) {
  const started = Date.now();
  let warned = false;
  while (token === pollToken && child && child.exitCode === null) {
    try {
      const r = await fetch(opts.url, { signal: AbortSignal.timeout(900) });
      if (r.ok) {
        if (token !== pollToken) return;
        out('[ready] ' + opts.url + ' answered 200 at ' + stamp());
        if (!opened) {
          opened = true;
          if (opts.open) openBrowser(opts.url);
        } else {
          out('[ready] reload the page: ' + opts.url);
        }
        return;
      }
    } catch {
      /* not up yet */
    }
    if (!warned && Date.now() - started > opts.waitMs) {
      warned = true;
      out('[warn] ' + opts.url + ' did not answer 200 within ' + opts.waitMs +
        ' ms (the service is still running; browser was not opened).');
    }
    await sleep(250);
  }
}

function showMenu() {
  state = 'menu';
  setTitle(' [stopped]');
  out('');
  out('============================================================');
  out(' ' + serviceName + ' is stopped.');
  out('   Enter  restart it in this window');
  out('   Q      quit and close this window');
  out('   Ctrl+C quit');
  out('============================================================');
  menuRl = createInterface({ input: process.stdin, output: process.stdout });
  menuRl.setPrompt('> ');
  menuRl.prompt();
  menuRl.on('SIGINT', () => quit('SIGINT at menu'));
  menuRl.on('line', (line) => {
    const answer = line.trim().toLowerCase();
    if (menuRl) {
      menuRl.close();
      menuRl = null;
    }
    if (answer === 'q' || answer === 'quit' || answer === 'exit') quit('quit');
    else spawnService();
  });
}

function onExit(code, signal) {
  closeLogFd();
  child = null;
  if (state === 'quitting') return;
  const how = code === null ? 'signal ' + String(signal) : 'code ' + String(code);
  out('[stopped] ' + serviceName + ' exited (' + how + ')' + (stopping ? ' after Ctrl+C' : ''));
  stopping = false;
  if (opts.log && opts.tail) printTail();
  if (!opts.restart) {
    out('[exit] --no-restart is set; closing.');
    process.exit(code ?? 0);
  }
  forceStop = false;
  showMenu();
}

function spawnService() {
  restartNo += 1;
  stopping = false;
  forceStop = false;
  state = 'running';
  setTitle('');
  let stdio = 'inherit';
  if (opts.log) {
    logFd = openSync(opts.log, 'a');
    stdio = ['ignore', logFd, logFd];
  }
  out('');
  out('[run] starting ' + serviceName + (restartNo > 1 ? ' (restart #' + (restartNo - 1) + ')' : '') +
    (opts.log ? ' (output -> ' + opts.log + ')' : '') + ' at ' + stamp());
  out('[run] the service runs in this window. Stop it with Ctrl+C; Enter restarts it, Q quits.');
  let c;
  try {
    c = spawn(opts.cmd, opts.args, {
      cwd: opts.cwd || process.cwd(),
      stdio,
      windowsHide: false,
    });
  } catch (e) {
    out('[error] cannot start ' + serviceName + ': ' + e.message);
    closeLogFd();
    state = 'idle';
    showMenu();
    return;
  }
  child = c;
  let settled = false;
  const settle = (code, signal) => {
    if (settled) return;
    settled = true;
    onExit(code, signal);
  };
  c.on('error', (e) => {
    out('[error] cannot start ' + serviceName + ': ' + e.message);
    settle(null, null);
  });
  c.once('exit', settle);
  const token = ++pollToken;
  if (opts.url) pollReady(token).catch((e) => out('[warn] readiness check failed: ' + e.message));
}

function quit(_why) {
  state = 'quitting';
  if (menuRl) {
    try { menuRl.close(); } catch { /* ignore */ }
    menuRl = null;
  }
  if (child && child.exitCode === null) {
    try { child.kill(); } catch { /* ignore */ }
    child = null;
  }
  out('[exit] closing window.');
  process.exit(0);
}

function onCtrlC() {
  if (state === 'running' && child && child.exitCode === null) {
    if (stopping) {
      out('[force] second Ctrl+C - force-killing ' + serviceName + '...');
      forceStop = true;
      try { child.kill(); } catch { /* ignore */ }
      return;
    }
    stopping = true;
    out('[stop] Ctrl+C received - waiting for ' + serviceName + ' to exit...');
    setTimeout(() => {
      if (state === 'running' && child && child.exitCode === null) {
        out('[hint] still running after 12 s. Press Ctrl+C again to force-kill it, or close this window.');
      }
    }, 12000);
    return;
  }
  quit('Ctrl+C');
}

process.on('SIGINT', onCtrlC);
process.on('SIGBREAK', onCtrlC);
process.on('uncaughtException', (e) => {
  out('[error] uncaught exception: ' + (e && e.stack ? e.stack : String(e)));
});

setTitle('');
if (!process.stdin.isTTY) out('[warn] stdin is not a terminal; the restart menu will be unavailable.');
spawnService();
