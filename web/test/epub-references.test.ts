// A content document's resource references, resolved against its address under the grant before Readium reads it (DES-0002,
// rule 6; T-0012's review, findings 2 and 4): resource attributes, srcset candidates, url() in style attributes and <style> text.
// Only XML is rewritten; HTML is returned unchanged. @xmldom/xmldom stands in for the browser's parser and serialiser. Also
// checks the Readium members the adapter patches (finding 3), so an upgrade that renames them fails here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FrameManager } from '@readium/navigator';
import { DOMParser, XMLSerializer, type Node as XmlNode } from '@xmldom/xmldom';
import { isReadiumBase, isXmlMediaType, resolveCssUrls, resolveReference, resolveReferences, resolveSrcset, type XmlTools } from '../src/features/reader/adapters/epub-references.ts';

const DOC = 'http://127.0.0.1:4174/r/GRANT/OEBPS/text/chapter-1.xhtml';
const AT = 'http://127.0.0.1:4174/r/GRANT/OEBPS';

const xml: XmlTools = {
  parse(markup) {
    let broken = false;
    const parser = new DOMParser({
      onError: (level: string) => {
        if (level !== 'warning') broken = true;
      },
    });
    try {
      const doc = parser.parseFromString(markup, 'application/xhtml+xml');
      return broken ? null : (doc as unknown as Document);
    } catch {
      return null;
    }
  },
  serialize: (doc) => new XMLSerializer().serializeToString(doc as unknown as XmlNode),
};

const page = (body: string, head = ''): string =>
  `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><head><title>One</title>${head}</head><body>${body}</body></html>`;

test('a reference is resolved against the document; fragments, empty values and URLs with a scheme are left as written', () => {
  assert.equal(resolveReference('../images/a.png', DOC), `${AT}/images/a.png`);
  assert.equal(resolveReference(' a b.png ', DOC), `${AT}/text/a%20b.png`);
  assert.equal(resolveReference('#note', DOC), '#note');
  assert.equal(resolveReference('', DOC), '');
  assert.equal(resolveReference('data:image/png;base64,AAAA', DOC), 'data:image/png;base64,AAAA');
});

test('each srcset candidate is resolved and keeps its descriptor; commas inside a URL and trailing commas are read as HTML does', () => {
  assert.equal(resolveSrcset('../images/a.png 1x, ../images/a@2x.png 2x', DOC), `${AT}/images/a.png 1x, ${AT}/images/a@2x.png 2x`);
  assert.equal(resolveSrcset('  ../images/small.png   480w ,../images/big.png 1024w', DOC), `${AT}/images/small.png 480w, ${AT}/images/big.png 1024w`);
  assert.equal(resolveSrcset('../images/a,b.png 2x', DOC), `${AT}/images/a,b.png 2x`);
  assert.equal(resolveSrcset('../images/a.png,, ../images/b.png 2x', DOC), `${AT}/images/a.png, ${AT}/images/b.png 2x`);
  assert.equal(resolveSrcset(' , ', DOC), '');
});

test('url() and @import targets in CSS are resolved; comments, other strings and absolute targets are left alone', () => {
  assert.equal(resolveCssUrls('background: url(../images/a.png)', DOC), `background: url("${AT}/images/a.png")`);
  assert.equal(resolveCssUrls("background:URL( '../images/a.png' ) no-repeat", DOC), `background:url("${AT}/images/a.png") no-repeat`);
  assert.equal(resolveCssUrls('@import "../styles/b.css"; @import url(c.css) screen;', DOC), `@import "${AT}/styles/b.css"; @import url("${AT}/text/c.css") screen;`);
  assert.equal(resolveCssUrls('/* url(a.png) */ p::before { content: "url(a.png)" }', DOC), '/* url(a.png) */ p::before { content: "url(a.png)" }');
  assert.equal(resolveCssUrls('background: url(#gradient), url(data:image/png;base64,AA)', DOC), 'background: url(#gradient), url(data:image/png;base64,AA)');
  assert.equal(resolveCssUrls('x: myurl(a.png); y: url(a b.png)', DOC), 'x: myurl(a.png); y: url(a b.png)', 'not a url() call CSS would read');
  assert.equal(resolveCssUrls('background: none', DOC), 'background: none');
});

test('a content document has its resource attributes, srcset, style attributes and <style> text resolved under the grant', () => {
  const markup = page(
    '<p style="background: url(../images/bg.png)">Text</p>' +
      '<img src="../images/a.png" srcset="../images/a.png 1x, ../images/a@2x.png 2x" alt=""/>' +
      '<picture><source srcset="../images/wide.png 1024w"/></picture>' +
      '<a href="chapter-2.xhtml#s1">next</a><a href="#here">here</a>' +
      '<svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="../images/c.png" width="1" height="1"/></svg>',
    '<link rel="stylesheet" href="../styles/book.css"/><style>body { background: url("../images/page.png") } p > em { color: red }</style>',
  );
  const out = resolveReferences(markup, 'application/xhtml+xml', DOC, xml);
  const doc = xml.parse(out);
  assert.ok(doc !== null, 'the result is well-formed XML');
  const one = (name: string): Element => {
    const element = doc.getElementsByTagName(name)[0];
    assert.ok(element !== undefined, name);
    return element;
  };
  assert.equal(one('link').getAttribute('href'), `${AT}/styles/book.css`);
  assert.equal(one('img').getAttribute('src'), `${AT}/images/a.png`);
  assert.equal(one('img').getAttribute('srcset'), `${AT}/images/a.png 1x, ${AT}/images/a@2x.png 2x`);
  assert.equal(one('source').getAttribute('srcset'), `${AT}/images/wide.png 1024w`);
  assert.equal(one('p').getAttribute('style'), `background: url("${AT}/images/bg.png")`);
  assert.equal(one('style').textContent, `body { background: url("${AT}/images/page.png") } p > em { color: red }`);
  assert.equal(one('image').getAttribute('xlink:href'), `${AT}/images/c.png`);
  const links = doc.getElementsByTagName('a');
  assert.equal(links[0]?.getAttribute('href'), 'chapter-2.xhtml#s1', 'links between documents are left to Readium');
  assert.equal(links[1]?.getAttribute('href'), '#here');
});

test('only XML is rewritten: HTML, markup that does not parse and a document with nothing to resolve come back unchanged', () => {
  const html = '<!DOCTYPE html><html><body><img src="a.png"><noscript><p title="</noscript><img src=x>"></p></noscript></body></html>';
  assert.equal(resolveReferences(html, 'text/html; charset=utf-8', DOC, xml), html, 'no HTML parse is re-serialised (finding 4)');
  const broken = '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="a.png"></body></html>';
  assert.equal(resolveReferences(broken, 'application/xhtml+xml', DOC, xml), broken);
  const plain = page('<p>Nothing to load</p>');
  assert.equal(resolveReferences(plain, 'application/xhtml+xml', DOC, xml), plain);
  assert.equal(isXmlMediaType('application/xhtml+xml; charset=utf-8'), true);
  assert.equal(isXmlMediaType('image/svg+xml'), true);
  assert.equal(isXmlMediaType('text/html'), false);
});

test("Readium's FrameManager still has the hide and show the adapter wraps to park hidden frames (finding 3)", () => {
  const proto = FrameManager.prototype as unknown as Record<string, unknown>;
  assert.equal(typeof proto.hide, 'function', 'FrameManager.prototype.hide: check parkHiddenFrames in adapters/epub.ts');
  assert.equal(typeof proto.show, 'function', 'FrameManager.prototype.show: check parkHiddenFrames in adapters/epub.ts');
});

test("Readium's marked <base> is told apart from the publication's own <base> and other nodes (T-0049)", () => {
  const doc = xml.parse('<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://example.org/" /><title>t</title></head><body><p data-readium="true">x</p></body></html>');
  assert.ok(doc !== null);
  // Readium makes its own and marks it (FrameBlobBuilder.finalizeDOM: `base.dataset.readium = "true"`).
  const ours = doc.createElement('base');
  ours.setAttribute('href', DOC);
  ours.setAttribute('data-readium', 'true');
  assert.equal(isReadiumBase(ours), true);
  assert.equal(isReadiumBase(doc.getElementsByTagName('base').item(0)), false, "the publication's own <base>");
  assert.equal(isReadiumBase(doc.getElementsByTagName('p').item(0)), false, 'another element marked data-readium');
  assert.equal(isReadiumBase(doc.createTextNode('base')), false);
  assert.equal(isReadiumBase('<base data-readium="true">'), false);
  assert.equal(isReadiumBase(null), false);
});

test("Readium's FrameBlobBuilder still adds a marked <base> with head.firstChild.before, as keepOutReadiumBase expects (T-0049)", () => {
  const source = readFileSync(new URL('../node_modules/@readium/navigator/dist/epub/frame/FrameBlobBuilder.js', import.meta.url), 'utf8');
  const check = 'check keepOutReadiumBase in adapters/epub.ts';
  const added = /(\w+)=\w+\.createElement\("base"\);\1\.href=\w+,\1\.dataset\.readium="true",\w+\.head\.firstChild\.before\(\1\)/.exec(source);
  assert.ok(added, `FrameBlobBuilder no longer adds its <base> as createElement("base"), dataset.readium, head.firstChild.before: ${check}`);
});
