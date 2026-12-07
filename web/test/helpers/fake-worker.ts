// A stand-in worker for the failure-injection tests: `node fake-worker.ts <mode> <staged original> <work dir>`. It runs WITHOUT the
// permission flags (the real command line is covered by worker-confinement.test.ts); what it does is what the test needs the
// worker to do: crash, hang, die, write a hostile manifest, flood its output.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [mode, original, workDir] = process.argv.slice(2) as [string, string, string];
const bytes = readFileSync(original);
const hash = createHash('sha256').update(bytes).digest('hex');
const text = bytes.toString('utf8');

const manifest = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ format: 'txt', schema_version: 1, normalisation: 'txt-norm-v1', content_version: hash, text_length: text.length, title_guess: null, ...over });

const writeGood = (): void => {
  writeFileSync(path.join(workDir, 'text.txt'), text);
  writeFileSync(path.join(workDir, 'manifest.json'), manifest());
};

// The test learns which process to look for from this file (a pid is not a secret).
writeFileSync(path.join(workDir, 'pid'), String(process.pid));

switch (mode) {
  case 'ok':
    writeGood();
    break;
  case 'crash':
    process.exit(1);
    break;
  case 'die':
    writeFileSync(path.join(workDir, 'text.txt'), 'partial');
    process.kill(process.pid, 'SIGKILL');
    break;
  case 'hang':
    writeFileSync(path.join(workDir, 'text.txt'), 'partial output');
    setInterval(() => undefined, 1000);
    break;
  case 'no-manifest':
    writeFileSync(path.join(workDir, 'text.txt'), text);
    break;
  case 'garbage-manifest':
    writeFileSync(path.join(workDir, 'text.txt'), text);
    writeFileSync(path.join(workDir, 'manifest.json'), '{not json');
    break;
  case 'wrong-hash':
    writeFileSync(path.join(workDir, 'text.txt'), text);
    writeFileSync(path.join(workDir, 'manifest.json'), manifest({ content_version: 'f'.repeat(64) }));
    break;
  case 'wrong-length':
    writeFileSync(path.join(workDir, 'text.txt'), text);
    writeFileSync(path.join(workDir, 'manifest.json'), manifest({ text_length: text.length + 1 }));
    break;
  case 'extra-key':
    writeFileSync(path.join(workDir, 'text.txt'), text);
    writeFileSync(path.join(workDir, 'manifest.json'), manifest({ title_guess: 'A title', author: 'someone' }));
    break;
  case 'unnormalised':
    writeFileSync(path.join(workDir, 'text.txt'), 'a\r\nb');
    writeFileSync(path.join(workDir, 'manifest.json'), manifest({ text_length: 4 }));
    break;
  case 'text-is-a-folder':
    mkdirSync(path.join(workDir, 'text.txt'));
    writeFileSync(path.join(workDir, 'manifest.json'), manifest());
    break;
  case 'reject-unknown-code':
    writeFileSync(path.join(workDir, 'error.json'), JSON.stringify({ code: 'host_refused' }));
    process.exit(3);
    break;
  case 'reject-garbage':
    writeFileSync(path.join(workDir, 'error.json'), 'nope');
    process.exit(3);
    break;
  case 'reject-no-file':
    process.exit(3);
    break;
  case 'flood':
    writeGood();
    for (let i = 0; i < 12; i += 1) process.stdout.write(Buffer.alloc(1024 * 1024, 0x61));
    setInterval(() => undefined, 1000);
    break;
  default:
    process.exit(64);
}
