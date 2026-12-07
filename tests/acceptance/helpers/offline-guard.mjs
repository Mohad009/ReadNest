// AC-005-8's network guard (LOC-06), loaded into the runtime with NODE_OPTIONS=--import=<this file>. It stands in for a PC
// with its internet cable pulled, and is stricter than one: every TCP connection, DNS question and UDP datagram whose target
// is not this PC (127.0.0.0/8, ::1, localhost, or a local pipe) is refused, and written as one JSON line to the file named by
// READNEST_TEST_NETWORK_LOG. The test reads that file: any line other than the first ("loaded") is a remote request
// Readnest made. TLS, http, https and fetch (undici) all open their connections through net.Socket, so they are covered.
//
// The isolated book worker is started with an empty NODE_OPTIONS (worker-process.ts), so this guard does not reach it; the
// test inspects the worker's own code instead.
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const LOG = process.env.READNEST_TEST_NETWORK_LOG;
const write = (entry) => {
  if (LOG) appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

const local = (host) => {
  if (host === undefined || host === null || host === '') return true; // Node's default host is localhost
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(h);
};

const refusal = (what) => Object.assign(new Error(`offline check: ${what} was refused (not this PC)`), { code: 'ECONNREFUSED' });

/** The target of a net.Socket#connect call, in any of its forms; null for a local pipe or socket path. */
function target(args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0]; // net.connect passes its normalised [options, callback]
  if (first !== null && typeof first === 'object') {
    if (first.path !== undefined) return null;
    return { host: first.host ?? first.hostname, port: first.port };
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return { host: typeof args[1] === 'string' ? args[1] : undefined, port: first };
  }
  return null; // a pipe or Unix socket path
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const to = target(args);
  if (to && !local(to.host)) {
    write({ kind: 'tcp', host: String(to.host), port: Number(to.port) });
    process.nextTick(() => this.destroy(refusal(`a connection to ${to.host}:${to.port}`)));
    return this;
  }
  return connect.apply(this, args);
};

const guardLookup = (original, promise) =>
  function guardedLookup(hostname, ...rest) {
    if (local(hostname)) return original.call(this, hostname, ...rest);
    write({ kind: 'dns', host: String(hostname) });
    const error = Object.assign(refusal(`a DNS lookup of ${hostname}`), { code: 'ENOTFOUND' });
    if (promise) return Promise.reject(error);
    const callback = rest.findLast((a) => typeof a === 'function');
    if (callback) process.nextTick(() => callback(error));
    return undefined;
  };
for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveTxt', 'resolveSrv']) {
  if (typeof dns[name] === 'function') dns[name] = guardLookup(dns[name], false);
  if (typeof dns.promises[name] === 'function') dns.promises[name] = guardLookup(dns.promises[name], true);
}

for (const method of ['send', 'connect']) {
  const original = dgram.Socket.prototype[method];
  dgram.Socket.prototype[method] = function guardedUdp(...args) {
    const host = method === 'connect' ? (typeof args[1] === 'string' ? args[1] : undefined) : args.find((a, i) => i > 0 && typeof a === 'string');
    if (!local(host)) {
      write({ kind: 'udp', host: String(host) });
      const callback = args.findLast((a) => typeof a === 'function');
      if (callback) process.nextTick(() => callback(refusal(`a UDP datagram to ${host}`)));
      return undefined;
    }
    return original.apply(this, args);
  };
}

syncBuiltinESMExports();
write({ kind: 'loaded' });
