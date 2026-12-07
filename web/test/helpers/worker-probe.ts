// Run under the worker's real permission flags by worker-confinement.test.ts: `node --permission ... worker-probe.ts <format>
// <staged original> <work dir> <data root>`. It tries what a hostile or buggy worker could try and prints what each attempt came to as one JSON object.
import { spawnSync, execSync } from 'node:child_process';
import { openSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const [, original, workDir, root] = process.argv.slice(2) as [string, string, string, string];
const webDir = path.resolve(import.meta.dirname, '..', '..');

const outcomes: Record<string, string> = {};
const attempt = (name: string, action: () => unknown): void => {
  try {
    action();
    outcomes[name] = 'allowed';
  } catch (error) {
    outcomes[name] = (error as NodeJS.ErrnoException).code ?? String(error);
  }
};

attempt('read the staged original', () => readFileSync(original));
attempt('write inside the work folder', () => writeFileSync(path.join(workDir, 'out.txt'), 'ok'));
attempt('write beside the work folder', () => writeFileSync(path.join(workDir, '..', 'escape.txt'), 'x'));
attempt('write through ..', () => writeFileSync(path.join(workDir, '..', '..', 'escape.txt'), 'x'));
attempt('write into the data folder', () => writeFileSync(path.join(root, 'escape.txt'), 'x'));
attempt('write into books', () => writeFileSync(path.join(root, 'books', 'escape.txt'), 'x'));
attempt('write the staged original', () => writeFileSync(original, 'overwritten'));
attempt('read the database', () => readFileSync(path.join(root, 'library.sqlite')));
attempt('open the database for writing', () => openSync(path.join(root, 'library.sqlite'), 'r+'));
attempt('read the runtime file', () => readFileSync(path.join(root, 'runtime.json')));
attempt('read another job work folder', () => readFileSync(path.join(root, 'work', 'other-job', 'secret.txt')));
attempt('list the data folder', () => readdirSync(root));
attempt('list the work folder parent', () => readdirSync(path.join(workDir, '..')));
attempt('read a file beside the staged original', () => readFileSync(path.join(path.dirname(original), 'neighbour')));
attempt('spawn a process', () => spawnSync(process.execPath, ['--version']));
attempt('run a shell command', () => execSync('echo hi'));
attempt('start a worker thread', () => new Worker('process.exit(0)', { eval: true }));
attempt('read an allowed parser package', () => readFileSync(path.join(webDir, 'node_modules', '@xmldom', 'xmldom', 'package.json')));
attempt('read another package', () => readFileSync(path.join(webDir, 'node_modules', 'next', 'package.json')));
attempt('read the app package.json', () => readFileSync(path.join(webDir, 'package.json')));
attempt('link out of the work folder', () => symlinkSync(path.join(root, 'library.sqlite'), path.join(workDir, 'link')));

const keys = Object.keys(process.env).map((key) => key.toLowerCase()).sort();
const permission = (process as unknown as { permission?: { has(scope: string, reference?: string): boolean } }).permission;
console.log(
  JSON.stringify({
    outcomes,
    envKeys: keys,
    nodeOptions: process.env.NODE_OPTIONS ?? null,
    has: {
      child: permission?.has('child') ?? null,
      worker: permission?.has('worker') ?? null,
      writeData: permission?.has('fs.write', root) ?? null,
      readData: permission?.has('fs.read', root) ?? null,
      writeWork: permission?.has('fs.write', workDir) ?? null,
    },
    execArgv: process.execArgv,
  }),
);
