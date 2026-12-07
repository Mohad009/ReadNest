// Worker confinement (DES-0001 and DES-0002, "Worker"; D-026; SECURITY.md: "Worker isolation must be proven on Windows"): a process
// started with the worker's real command line cannot write outside its work folder, read the database or anything else outside
// web/worker/, the two parser packages and its one staged file, or spawn a child process. The probe in helpers/ is what runs in place of prepare.ts; the flags, the
// environment and the folder list come from workerCommand(), the code the job runner uses.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { WORKER_HEAP_MB, WORKER_PACKAGES, WORKER_SCRIPT, workerCommand, workerPackageDir } from '../src/lib/local/worker-process.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-confinement-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const PROBE = path.join(import.meta.dirname, 'helpers', 'worker-probe.ts');

/** A data folder shaped like the runtime's, with a database file and another job's work folder to protect. */
function dataFolder(name: string) {
  const root = path.join(scratch, name);
  const jobId = '22222222-2222-4222-8222-222222222222';
  const staging = path.join(root, 'staging', jobId);
  const work = path.join(root, 'work', jobId);
  for (const dir of [staging, work, path.join(root, 'books'), path.join(root, 'work', 'other-job')]) mkdirSync(dir, { recursive: true });
  const original = path.join(staging, 'original');
  writeFileSync(original, 'a book\n');
  writeFileSync(path.join(staging, 'neighbour'), 'not the worker\'s');
  writeFileSync(path.join(root, 'library.sqlite'), 'SQLite format 3\0 the library');
  writeFileSync(path.join(root, 'runtime.json'), '{"control_secret":"s3cret"}');
  writeFileSync(path.join(root, 'work', 'other-job', 'secret.txt'), 'another job');
  return { root, original, work };
}

function runProbe(folder: ReturnType<typeof dataFolder>) {
  const { command, args, env } = workerCommand({ script: PROBE, format: 'epub', original: folder.original, workDir: folder.work });
  const result = spawnSync(command, [...args, folder.root], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(result.status, 0, `the probe ran to the end: ${result.stderr}`);
  return JSON.parse(result.stdout) as {
    outcomes: Record<string, string>;
    envKeys: string[];
    nodeOptions: string | null;
    has: Record<string, boolean | null>;
    execArgv: string[];
  };
}

test('confinement: the worker can read its staged original and write in its work folder, and nothing else', () => {
  const folder = dataFolder('allowed');
  const { outcomes } = runProbe(folder);
  assert.equal(outcomes['read the staged original'], 'allowed');
  assert.equal(outcomes['write inside the work folder'], 'allowed');
  assert.equal(outcomes['read an allowed parser package'], 'allowed');
  const allowed = ['read the staged original', 'write inside the work folder', 'read an allowed parser package'];
  const denied = Object.entries(outcomes).filter(([name]) => !allowed.includes(name));
  assert.ok(denied.length >= 12);
  for (const [name, outcome] of denied) assert.equal(outcome, 'ERR_ACCESS_DENIED', name);
  assert.equal(readFileSync(path.join(folder.work, 'out.txt'), 'utf8'), 'ok');
});

test('confinement: it cannot write outside its folder, and nothing it tried reached the disk', () => {
  const folder = dataFolder('writes');
  const before = readFileSync(folder.original, 'utf8');
  const { outcomes } = runProbe(folder);
  for (const name of ['write beside the work folder', 'write through ..', 'write into the data folder', 'write into books', 'write the staged original']) {
    assert.equal(outcomes[name], 'ERR_ACCESS_DENIED', name);
  }
  assert.equal(existsSync(path.join(folder.root, 'work', 'escape.txt')), false);
  assert.equal(existsSync(path.join(folder.root, 'escape.txt')), false);
  assert.equal(existsSync(path.join(folder.root, 'books', 'escape.txt')), false);
  assert.equal(readFileSync(folder.original, 'utf8'), before, 'the staged original is read-only to the worker');
  assert.deepEqual(readdirSync(folder.work).sort(), ['out.txt'], 'the work folder holds only what the probe was allowed to write');
});

test('confinement: it cannot read the database, the runtime file, another job or list the data folder', () => {
  const folder = dataFolder('reads');
  const database = readFileSync(path.join(folder.root, 'library.sqlite'));
  const { outcomes } = runProbe(folder);
  for (const name of [
    'read the database',
    'open the database for writing',
    'read the runtime file',
    'read another job work folder',
    'list the data folder',
    'list the work folder parent',
    'read a file beside the staged original',
    'read another package',
    'read the app package.json',
  ]) {
    assert.equal(outcomes[name], 'ERR_ACCESS_DENIED', name);
  }
  assert.deepEqual(readFileSync(path.join(folder.root, 'library.sqlite')), database, 'the database is unchanged');
});

test('confinement: it cannot spawn a child process, run a shell command or start a worker thread', () => {
  const folder = dataFolder('spawn');
  const { outcomes, has } = runProbe(folder);
  assert.equal(outcomes['spawn a process'], 'ERR_ACCESS_DENIED');
  assert.equal(outcomes['run a shell command'], 'ERR_ACCESS_DENIED');
  assert.equal(outcomes['start a worker thread'], 'ERR_ACCESS_DENIED');
  assert.equal(has.child, false);
  assert.equal(has.worker, false);
});

test('confinement: it cannot make a link in its work folder that points at the database', () => {
  const folder = dataFolder('link');
  const { outcomes } = runProbe(folder);
  assert.ok(['ERR_ACCESS_DENIED', 'EPERM'].includes(outcomes['link out of the work folder']!), outcomes['link out of the work folder']);
  assert.equal(existsSync(path.join(folder.work, 'link')), false);
});

// Windows adds its own standard variables to every new process whatever environment it is given (checked: even `env: {}` gets
// them), so they are not the worker's to control; the runner's own variables, such as the data folder, must not reach it.
const WINDOWS_DEFAULTS = ['homedrive', 'homepath', 'logonserver', 'systemdrive', 'temp', 'userdomain', 'username', 'userprofile', 'windir'];

test('confinement: the environment is SystemRoot, PATH and an empty NODE_OPTIONS (plus what Windows adds), and the heap is capped', () => {
  const folder = dataFolder('env');
  process.env.READNEST_TEST_SECRET = 'leaks-if-inherited';
  process.env.READNEST_DATA_DIR = folder.root;
  const { envKeys, nodeOptions, execArgv } = runProbe(folder);
  delete process.env.READNEST_TEST_SECRET;
  delete process.env.READNEST_DATA_DIR;
  assert.deepEqual(envKeys.filter((key) => !['systemroot', 'path', 'node_options', ...WINDOWS_DEFAULTS].includes(key)), [], `unexpected variables: ${envKeys.join(', ')}`);
  assert.ok(!envKeys.includes('readnest_test_secret') && !envKeys.includes('readnest_data_dir'));
  assert.equal(nodeOptions, '');
  assert.ok(execArgv.includes('--permission'));
  assert.ok(execArgv.includes(`--max-old-space-size=${WORKER_HEAP_MB}`));
  assert.equal(WORKER_HEAP_MB, 512);
});

test('workerCommand: the flags are exactly the worker folder, the two parser packages, the original, the work folder, the heap cap and the permission model', () => {
  const original = 'C:\\data, with a comma\\staging\\job\\original';
  const work = 'C:\\data, with a comma\\work\\job';
  const { command, args, env } = workerCommand({ format: 'pdf', original, workDir: work });
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [
    '--permission',
    `--allow-fs-read=${path.dirname(WORKER_SCRIPT)}`,
    ...WORKER_PACKAGES.map((name) => `--allow-fs-read=${workerPackageDir(name)}`),
    `--allow-fs-read=${original}`,
    `--allow-fs-write=${work}`,
    '--max-old-space-size=512',
    WORKER_SCRIPT,
    'pdf',
    original,
    work,
  ]);
  assert.ok(!args.some((arg) => /allow-(child-process|worker|addons|wasi|net)/.test(arg)), 'nothing but the file paths is allowed');
  assert.deepEqual(Object.keys(env).sort(), Object.keys(env).filter((key) => ['SystemRoot', 'PATH', 'NODE_OPTIONS'].includes(key)).sort());
  assert.equal(env.NODE_OPTIONS, '');
  assert.equal(path.basename(WORKER_SCRIPT), 'prepare.ts');
  assert.equal(path.basename(path.dirname(WORKER_SCRIPT)), 'worker');
  assert.ok(existsSync(WORKER_SCRIPT));
});

test('worker: the real worker imports nothing outside web/worker/ but node: modules and the two parser packages', () => {
  const dir = path.dirname(WORKER_SCRIPT);
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(path.join(dir, file), 'utf8');
    for (const match of source.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)) {
      const specifier = match[1]!;
      assert.ok(specifier.startsWith('node:') || /^\.\/[A-Za-z0-9._-]+\.ts$/.test(specifier) || specifier === '@xmldom/xmldom', `${file} imports ${specifier}`);
    }
    assert.ok(!/\brequire\(/.test(source), `${file} has no require`);
    for (const match of source.matchAll(/\bimport\(\s*([^)]*)\)/g)) {
      assert.equal(match[1], "'pdfjs-dist/legacy/build/pdf.mjs'", `${file}: the only dynamic import is PDF.js`);
    }
  }
});
