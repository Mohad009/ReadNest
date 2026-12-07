// An EPUB whose package declares tricky media types (R1-F1 of T-0010's review), shared by the worker and runner tests.
// @ts-expect-error -- a plain JavaScript module with no type declarations
import * as corpus from '../../tests/fixtures/corpus.mjs';

export function trickyEpub(): Buffer {
  const script = '<script>alert(document.domain)</script>';
  return corpus.epub({
    title: 'Tricky Types',
    creator: corpus.LANTERN_CREATOR,
    chapters: [{ id: 'plain', title: 'Plain', body: '<p id="p1">Plain.</p>' }],
    extra: [
      { name: 'param.xhtml', data: `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body><p onclick="evil()">x</p>${script}</body></html>`, mediaType: 'application/xhtml+xml; charset=utf-8', id: 'param', inSpine: true },
      { name: 'upper.xhtml', data: `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${script}</body></html>`, mediaType: 'APPLICATION/XHTML+XML', id: 'upper', inSpine: true },
      { name: 'img.svg', data: `<svg xmlns="http://www.w3.org/2000/svg" onload="evil()">${script}</svg>`, mediaType: 'image/svg+xml;charset=utf-8', id: 'svgp' },
      { name: 'data.xml', data: `<?xml version="1.0"?><root><h:script xmlns:h="http://www.w3.org/1999/xhtml">alert(1)</h:script></root>`, mediaType: 'application/xml', id: 'xml' },
      { name: 'fake.png', data: `<html xmlns="http://www.w3.org/1999/xhtml"><body>${script}</body></html>`, mediaType: 'image/png', id: 'fakepng', inSpine: true },
      { name: 'evil.js', data: 'alert(1)', mediaType: 'text/javascript;charset=utf-8', id: 'js' },
      { name: 'odd.bin', data: Buffer.from([1, 2, 3, 4]), mediaType: 'application/x-something', id: 'odd' },
      { name: 'odd.html', data: `<html><body>${script}</body></html>`, mediaType: 'application/x-something-else', id: 'oddhtml' },
      { name: 'font.otf', data: Buffer.from('OTTO font bytes'), mediaType: 'font/otf', id: 'font' },
    ],
  });
}

export const STORED_TYPES = /^(application\/xhtml\+xml|application\/xml|image\/svg\+xml|text\/css|image\/(png|jpeg|gif|webp)|font\/(otf|ttf|woff|woff2|sfnt|collection)|application\/(font-woff|font-woff2|font-sfnt|vnd\.ms-opentype|x-font-ttf|x-font-otf|x-font-truetype|x-font-opentype)|(audio|video)\/[a-z0-9.+-]{1,50}|application\/octet-stream)$/;

