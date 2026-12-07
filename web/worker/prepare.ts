// The worker (DES-0001 and DES-0002, "Worker"; D-026): one process per job, started by the job runner as
//   node --permission --allow-fs-read=<web/worker/> --allow-fs-read=<the two parser packages> --allow-fs-read=<staged original>
//        --allow-fs-write=<work dir> --max-old-space-size=512 worker/prepare.ts <format> <staged original> <work dir>
// It reads the staged original and writes the prepared output into the work dir, `manifest.json` last, and exits 0; or it writes
// `error.json` ({code}) and exits 3 for a rejected file. It never sees the database or any other path, and it cannot spawn a
// process. It imports nothing outside web/worker/ except @xmldom/xmldom and pdfjs-dist, the parsers D-025 names.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { prepareEpub } from './epub.ts';
import { preparePdf } from './pdf.ts';
import { prepareTxt } from './txt.ts';

const EXIT_REJECTED = 3;

/** A new file in the work dir. The permission model denies fsync to the worker, so the job runner flushes the output before it publishes it. */
function writeNew(file: string, content: string | Uint8Array): void {
  writeFileSync(file, content, typeof content === 'string' ? { encoding: 'utf8', flag: 'wx' } : { flag: 'wx' });
}

function rejected(workDir: string, code: string): number {
  writeNew(path.join(workDir, 'error.json'), JSON.stringify({ code }));
  return EXIT_REJECTED;
}

async function main(): Promise<number> {
  const [format, original, workDir] = process.argv.slice(2);
  if (!format || !original || !workDir) {
    console.error('usage: prepare.ts <txt|epub|pdf> <staged original> <work dir>');
    return 2;
  }
  const bytes = readFileSync(original);
  // The manifest goes last everywhere: a work dir without one is an unfinished job.
  switch (format) {
    case 'txt': {
      const result = prepareTxt(bytes);
      if (!result.ok) return rejected(workDir, result.code);
      writeNew(path.join(workDir, 'text.txt'), result.text);
      writeNew(path.join(workDir, 'manifest.json'), JSON.stringify(result.manifest));
      return 0;
    }
    case 'epub': {
      const result = prepareEpub(bytes);
      if (!result.ok) return rejected(workDir, result.code);
      mkdirSync(path.join(workDir, 'r'));
      for (const [key, data] of result.files) writeNew(path.join(workDir, 'r', key), data);
      if (result.cover) writeNew(path.join(workDir, 'cover'), result.cover);
      writeNew(path.join(workDir, 'publication.json'), JSON.stringify(result.publication));
      writeNew(path.join(workDir, 'manifest.json'), JSON.stringify(result.manifest));
      return 0;
    }
    case 'pdf': {
      const result = await preparePdf(bytes);
      if (!result.ok) return rejected(workDir, result.code);
      writeNew(path.join(workDir, 'manifest.json'), JSON.stringify(result.manifest));
      return 0;
    }
    default:
      console.error('unknown format');
      return 2;
  }
}

process.exitCode = await main();
