// The project-authored EPUB/PDF corpus (D-034; DES-0002 and DES-0003, "Verification and acceptance evidence"), the
// Arabic TXT sample, which gained a passage with diacritics for in-book search (DES-0003), and a long TXT book.
//
// Every book here is written from text this project wrote, under the MIT licence like the TXT fixtures. The
// builders use only `node:` modules, and the committed files never use zlib compression (ZIP entries are stored, PNG
// data uses stored deflate blocks), so the same code writes the same bytes on every Node version. Only bombEpub(),
// generated at test time and never committed, deflates. `node tests/fixtures/corpus.mjs`
// (from web/) rewrites the committed files; web/test/fixtures-corpus.test.ts checks that they match.
//
// The builders are exported too: the acceptance tests use them for files too large or too hostile to commit
// (an archive bomb, 10,001 entries, a 100 MiB upload).
import { createCipheriv, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------------------------------------------
// ZIP (APPNOTE 6.3.x, the subset EPUB needs). Times are fixed at 1980-01-01 00:00 so output is reproducible.
// ---------------------------------------------------------------------------------------------------------------

/**
 * entries: [{ name, data, method?: 'store'|'deflate', declaredSize?: number }]. `declaredSize` lies about the
 * uncompressed size in both headers (for limit tests). Names are written as given, byte for byte (UTF-8 flag set).
 */
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const deflate = entry.method === 'deflate';
    const body = deflate ? deflateRawSync(data, { level: 9 }) : data;
    const crc = crc32(data) >>> 0;
    const size = entry.declaredSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x0021, 12); // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// ---------------------------------------------------------------------------------------------------------------
// PNG: a solid colour with a lighter band, written with stored (uncompressed) deflate blocks.
// ---------------------------------------------------------------------------------------------------------------

function storedZlib(raw) {
  const blocks = [Buffer.from([0x78, 0x01])];
  for (let at = 0; at < raw.length || at === 0; at += 65535) {
    const part = raw.subarray(at, Math.min(at + 65535, raw.length));
    const head = Buffer.alloc(5);
    head[0] = at + 65535 >= raw.length ? 1 : 0;
    head.writeUInt16LE(part.length, 1);
    head.writeUInt16LE(~part.length & 0xffff, 3);
    blocks.push(head, part);
    if (raw.length === 0) break;
  }
  let a = 1;
  let b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(((b << 16) | a) >>> 0, 0);
  blocks.push(adler);
  return Buffer.concat(blocks);
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed) >>> 0, 0);
  return Buffer.concat([length, typed, crc]);
}

export function png(width, height, [r, g, b]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    const band = y > height * 0.4 && y < height * 0.6;
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = band ? Math.min(255, r + 60) : r;
      row[2 + x * 3] = band ? Math.min(255, g + 60) : g;
      row[3 + x * 3] = band ? Math.min(255, b + 60) : b;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', storedZlib(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------------------------------------------

const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const OPS_NS = 'http://www.idpf.org/2007/ops';

function escapeXml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A chapter document. `body` is trusted XHTML written by this file. */
export function xhtml({ title, lang = 'en', dir, body, head = '', prolog = '' }) {
  const dirAttr = dir ? ` dir="${dir}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n${prolog}<html xmlns="${XHTML_NS}" xmlns:epub="${OPS_NS}" xml:lang="${lang}" lang="${lang}"${dirAttr}>\n<head>\n<meta charset="UTF-8"/>\n<title>${escapeXml(title)}</title>\n<link rel="stylesheet" type="text/css" href="style.css"/>\n${head}</head>\n<body>\n${body}\n</body>\n</html>\n`;
}

const CONTAINER = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

const STYLE = `body { font-family: serif; line-height: 1.5; }
h1 { font-size: 1.6em; }
table { border-collapse: collapse; }
td, th { border: 1px solid #888; padding: 0.2em 0.5em; }
aside { font-size: 0.9em; }
`;

/**
 * Builds an EPUB. options:
 *  version 2|3, identifier, title (null: no dc:title text), creator (null: none), lang, direction ('rtl' for
 *  page-progression-direction), chapters [{ id, title, body, dir? }], cover (PNG bytes), layout ('pre-paginated'),
 *  extra [{ name, data, mediaType?, id?, inSpine? }] added to the archive (and to the manifest when mediaType is set),
 *  encryptionXml, rightsXml, opfProlog (text inserted before <package>), rawEntries [{ name, data }] appended
 *  as is, mimetype (override), mimetypeFirst (default true).
 */
export function epub(options) {
  const {
    version = 3,
    identifier = 'urn:uuid:00000000-0000-4000-8000-000000000000',
    title = 'Untitled',
    creator = null,
    lang = 'en',
    direction,
    chapters,
    cover,
    layout,
    extra = [],
    encryptionXml,
    rightsXml,
    opfProlog = '',
    rawEntries = [],
    mimetype = 'application/epub+zip',
    mimetypeFirst = true,
  } = options;

  const manifest = [];
  const spine = [];
  const files = [];

  files.push({ name: 'OEBPS/style.css', data: STYLE });
  manifest.push(`<item id="css" href="style.css" media-type="text/css"/>`);

  for (const chapter of chapters) {
    files.push({ name: `OEBPS/${chapter.id}.xhtml`, data: xhtml({ title: chapter.title, lang, dir: chapter.dir, body: chapter.body, head: chapter.head, prolog: chapter.prolog }) });
    manifest.push(`<item id="${chapter.id}" href="${chapter.id}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${chapter.id}"/>`);
  }

  if (cover) {
    files.push({ name: 'OEBPS/images/cover.png', data: cover });
    manifest.push(version === 3 ? `<item id="cover-image" href="images/cover.png" media-type="image/png" properties="cover-image"/>` : `<item id="cover-image" href="images/cover.png" media-type="image/png"/>`);
  }

  for (const file of extra) {
    files.push({ name: `OEBPS/${file.name}`, data: file.data });
    if (file.mediaType) {
      const id = file.id ?? file.name.replace(/[^A-Za-z0-9]/g, '-');
      manifest.push(`<item id="${id}" href="${file.name}" media-type="${file.mediaType}"/>`);
      if (file.inSpine) spine.push(`<itemref idref="${id}"/>`);
    }
  }

  const navList = chapters.map((c) => `<li><a href="${c.id}.xhtml">${escapeXml(c.title)}</a></li>`).join('\n');
  if (version === 3) {
    const nav = xhtml({ title: 'Contents', lang, body: `<nav epub:type="toc" id="toc"><h1>Contents</h1>\n<ol>\n${navList}\n</ol></nav>` });
    files.push({ name: 'OEBPS/nav.xhtml', data: nav });
    manifest.push(`<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`);
  } else {
    const points = chapters
      .map((c, i) => `<navPoint id="np-${i + 1}" playOrder="${i + 1}"><navLabel><text>${escapeXml(c.title)}</text></navLabel><content src="${c.id}.xhtml"/></navPoint>`)
      .join('\n');
    const ncx = `<?xml version="1.0" encoding="UTF-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="${identifier}"/></head><docTitle><text>${escapeXml(title ?? '')}</text></docTitle><navMap>\n${points}\n</navMap></ncx>\n`;
    files.push({ name: 'OEBPS/toc.ncx', data: ncx });
    manifest.push(`<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`);
  }

  const meta = [
    `<dc:identifier id="bookid">${identifier}</dc:identifier>`,
    title === null ? '<dc:title></dc:title>' : `<dc:title>${escapeXml(title)}</dc:title>`,
    creator ? `<dc:creator>${escapeXml(creator)}</dc:creator>` : '',
    `<dc:language>${lang}</dc:language>`,
    version === 3 ? '<meta property="dcterms:modified">2026-11-19T00:00:00Z</meta>' : '',
    version === 2 && cover ? '<meta name="cover" content="cover-image"/>' : '',
    layout ? `<meta property="rendition:layout">${layout}</meta>` : '',
  ]
    .filter(Boolean)
    .join('\n    ');
  const spineAttrs = [version === 2 ? 'toc="ncx"' : '', direction ? `page-progression-direction="${direction}"` : ''].filter(Boolean).join(' ');
  const opf = `<?xml version="1.0" encoding="UTF-8"?>\n${opfProlog}<package xmlns="http://www.idpf.org/2007/opf" version="${version === 3 ? '3.0' : '2.0'}" unique-identifier="bookid" xml:lang="${lang}"${layout ? ' prefix="rendition: http://www.idpf.org/vocab/rendition/#"' : ''}>
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    ${meta}
  </metadata>
  <manifest>
    ${manifest.join('\n    ')}
  </manifest>
  <spine${spineAttrs ? ' ' + spineAttrs : ''}>
    ${spine.join('\n    ')}
  </spine>
</package>
`;

  const entries = [];
  const mime = { name: 'mimetype', data: mimetype };
  if (mimetypeFirst) entries.push(mime);
  entries.push({ name: 'META-INF/container.xml', data: CONTAINER });
  if (encryptionXml) entries.push({ name: 'META-INF/encryption.xml', data: encryptionXml });
  if (rightsXml) entries.push({ name: 'META-INF/rights.xml', data: rightsXml });
  entries.push({ name: 'OEBPS/package.opf', data: opf });
  entries.push(...files);
  if (!mimetypeFirst) entries.push(mime);
  entries.push(...rawEntries);
  return zip(entries);
}

// ---------------------------------------------------------------------------------------------------------------
// The project's text
// ---------------------------------------------------------------------------------------------------------------

const ENGLISH_LINES = [
  'The lantern swung on its hook as the path climbed away from the harbour.',
  'Mira counted the steps under her breath, the way her grandmother had taught her.',
  'Below them the town folded its lights one window at a time.',
  'A gull complained from the wall and then thought better of it.',
  'The wind smelled of salt, rope and the last of the summer bread.',
  'Every fortieth step there was a stone with a letter cut into it.',
  'Nobody in the town remembered who had cut the letters, or why.',
  'Tomas held the map upside down and insisted it was the right way round.',
];

function englishPassage(n) {
  const a = ENGLISH_LINES[n % ENGLISH_LINES.length];
  const b = ENGLISH_LINES[(n * 3 + 1) % ENGLISH_LINES.length];
  const c = ENGLISH_LINES[(n * 5 + 2) % ENGLISH_LINES.length];
  return `Passage ${n}. ${a} ${b} ${c}`;
}

const ARABIC_LINES = [
  'تأرجح الفانوس على خطّافه بينما صعد الطريق بعيدًا عن الميناء.',
  'عدّت ميرا الدرجات بصوت خافت، كما علّمتها جدّتها.',
  'وفي الأسفل أطفأت البلدة أضواءها نافذةً بعد نافذة.',
  'كانت الريح تحمل رائحة الملح والحبال وآخر خبز الصيف.',
  'وعند كل درجة أربعين حجرٌ نُقش عليه حرف.',
  'لم يتذكّر أحد في البلدة من نقش الحروف، ولا لماذا.',
];

function arabicPassage(n) {
  const a = ARABIC_LINES[n % ARABIC_LINES.length];
  const b = ARABIC_LINES[(n * 5 + 1) % ARABIC_LINES.length];
  return `المقطع ${n}. ${a} ${b}`;
}

/**
 * DES-0003 Behaviour 6: in-book search ignores Arabic diacritics (U+064B–U+065F, U+0670) and tatweel (U+0640), so
 * `كتاب` finds `كِتَابٌ`. This passage, in the Arabic EPUB and the Arabic TXT, writes words with them; no other text in
 * either book holds the plain words of ARABIC_SEARCH. Written in Unicode NFC, as the TXT normalisation stores it.
 */
export const ARABIC_DIACRITICS_PASSAGE = 'كَانَ عَلَى الرَّفِّ كِتَابٌ قَدِيمٌ، وَعَلَى غِلَافِهِ صُورَةُ الـمـنـارة. فَتَحَتْ مَهَا الكِتَابَ وَقَرَأَتْ مِنْهُ سَطْرًا بِصَوْتٍ خَافِتٍ.'.normalize('NFC');

/** Queries without diacritics or tatweel, how the passage writes them, and how many matches each has in either book. */
export const ARABIC_SEARCH = [
  { query: 'كتاب', written: 'كِتَابٌ', matches: 2 },
  { query: 'المنارة', written: 'الـمـنـارة', matches: 1 },
];

function paragraphs(count, make, start = 1) {
  const out = [];
  for (let i = start; i < start + count; i++) out.push(`<p id="p${i}">${escapeXml(make(i))}</p>`);
  return out.join('\n');
}

export const LANTERN_TITLE = 'The Lantern Walk';
export const LANTERN_CREATOR = 'Readnest fixture authors';
export const ARABIC_TITLE = 'رحلة المصباح';
export const ARABIC_CREATOR = 'مؤلفو نماذج ريدنست';

/**
 * DES-0003 Behaviour 7 and 8: near the start of chapter 1 of The Lantern Walk, a `role="doc-noteref"` footnote (its note
 * an `aside role="doc-footnote"`, hidden in the text), a link to a paragraph in the middle of chapter 3, and a link to
 * another site (DES-0002 rule 7; example.org, a domain reserved for examples). Chapter 1 keeps its
 * `epub:type="noteref"` footnote after passage 40.
 */
export const LANTERN_NOTEREF = { id: 'ref-2', text: '2', paragraph: 'the-climb', note: 'A second note: there are four hundred steps from the harbour to the hilltop.' };
export const LANTERN_INTERNAL_LINK = { text: 'Go on to the hilltop', from: 'the-climb', href: 'chapter-3.xhtml#the-view', target: 'the-view', targetText: 'From the hilltop the whole harbour lay open below them.' };
export const LANTERN_EXTERNAL_LINK = { text: 'the walk on the town map', from: 'the-climb', href: 'https://example.org/lantern-walk' };
export const LANTERN_EPUB_TYPE_NOTEREF = { id: 'ref-1', text: '1', note: 'A note: the letters spell a word only when read from the top of the hill.' };

function lanternWalk() {
  const climb = `<p id="${LANTERN_NOTEREF.paragraph}">Mira looked up at the long climb ahead.<a role="doc-noteref" href="#note-2" id="${LANTERN_NOTEREF.id}">${LANTERN_NOTEREF.text}</a> <a href="${LANTERN_INTERNAL_LINK.href}">${LANTERN_INTERNAL_LINK.text}</a>, or see <a href="${LANTERN_EXTERNAL_LINK.href}">${LANTERN_EXTERNAL_LINK.text}</a>.</p>\n<aside role="doc-footnote" id="note-2"><p>${LANTERN_NOTEREF.note}</p></aside>`;
  const chapter1 = `<h1>Chapter 1. The harbour steps</h1>\n${paragraphs(3, englishPassage, 1)}\n${climb}\n${paragraphs(37, englishPassage, 4)}\n<p>Mira stopped at the first lettered stone.<a epub:type="noteref" href="#note-1" id="${LANTERN_EPUB_TYPE_NOTEREF.id}">${LANTERN_EPUB_TYPE_NOTEREF.text}</a></p>\n<aside epub:type="footnote" id="note-1"><p>${LANTERN_EPUB_TYPE_NOTEREF.note}</p></aside>\n${paragraphs(20, englishPassage, 41)}`;
  const chapter2 = `<h1>Chapter 2. The lettered stones</h1>\n${paragraphs(25, englishPassage, 61)}\n<table><caption>Stones they passed</caption><tr><th>Chapter</th><th>Place</th></tr><tr><td>1</td><td>Harbour steps</td></tr><tr><td>2</td><td>The old wall</td></tr><tr><td>3</td><td>The hilltop</td></tr></table>\n<p><img src="images/stone.png" alt="A lettered stone"/></p>\n${paragraphs(25, englishPassage, 86)}`;
  const chapter3 = `<h1>Chapter 3. The hilltop</h1>\n${paragraphs(20, englishPassage, 111)}\n<p id="${LANTERN_INTERNAL_LINK.target}">${LANTERN_INTERNAL_LINK.targetText}</p>\n${paragraphs(20, englishPassage, 131)}\n<p>From the top, the letters read: HOME.</p>`;
  return epub({
    version: 3,
    identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e01',
    title: LANTERN_TITLE,
    creator: LANTERN_CREATOR,
    lang: 'en',
    chapters: [
      { id: 'chapter-1', title: 'Chapter 1. The harbour steps', body: chapter1 },
      { id: 'chapter-2', title: 'Chapter 2. The lettered stones', body: chapter2 },
      { id: 'chapter-3', title: 'Chapter 3. The hilltop', body: chapter3 },
    ],
    cover: png(60, 90, [46, 94, 78]),
    extra: [{ name: 'images/stone.png', data: png(40, 24, [120, 110, 96]), mediaType: 'image/png', id: 'stone' }],
  });
}

function arabicLantern() {
  const ch1 = `<h1>الفصل الأول. درجات الميناء</h1>\n${paragraphs(3, arabicPassage, 1)}\n<p id="diacritics">${escapeXml(ARABIC_DIACRITICS_PASSAGE)}</p>\n${paragraphs(42, arabicPassage, 4)}`;
  const ch2 = `<h1>الفصل الثاني. الحجارة المنقوشة</h1>\n${paragraphs(45, arabicPassage, 46)}`;
  return epub({
    version: 3,
    identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e02',
    title: ARABIC_TITLE,
    creator: ARABIC_CREATOR,
    lang: 'ar',
    direction: 'rtl',
    chapters: [
      { id: 'chapter-1', title: 'الفصل الأول. درجات الميناء', body: ch1, dir: 'rtl' },
      { id: 'chapter-2', title: 'الفصل الثاني. الحجارة المنقوشة', body: ch2, dir: 'rtl' },
    ],
    cover: png(60, 90, [94, 62, 46]),
  });
}

function mixedDirection() {
  const body = [];
  for (let i = 1; i <= 30; i++) {
    body.push(`<p dir="auto">${escapeXml(i % 2 ? englishPassage(i) : arabicPassage(i))}</p>`);
    if (i % 5 === 0) body.push(`<p dir="auto">${escapeXml(`Mira wrote ${ARABIC_LINES[i % ARABIC_LINES.length]} in her notebook, then underlined it twice.`)}</p>`);
  }
  return epub({
    version: 2,
    identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e03',
    title: 'Two Directions',
    creator: LANTERN_CREATOR,
    lang: 'en',
    chapters: [
      { id: 'part-1', title: 'Part one', body: `<h1>Part one</h1>\n${body.slice(0, 18).join('\n')}` },
      { id: 'part-2', title: 'Part two', body: `<h1>Part two</h1>\n${body.slice(18).join('\n')}` },
    ],
  });
}

function noMetadata() {
  return epub({
    version: 3,
    identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e04',
    title: null,
    creator: null,
    lang: 'en',
    chapters: [{ id: 'only', title: 'Untitled', body: paragraphs(12, englishPassage, 200) }],
  });
}

/**
 * DES-0004 Behaviour 3 (search ignoring Arabic diacritics) and sort by author: an Arabic EPUB whose title and author both
 * carry diacritics (`*Plain` is the same text without them, as a reader would type it), and an English EPUB by an
 * author who sorts before the others (`Anders Vale` before `Readnest fixture authors`).
 */
export const VOCALISED_ARABIC = {
  title: 'قِنْدِيلُ الْمَرْفَأِ'.normalize('NFC'),
  titlePlain: 'قنديل المرفأ',
  author: 'مَهَا الصَّبَّاغُ'.normalize('NFC'),
  authorPlain: 'مها الصباغ',
};
export const SALT_ROAD = { title: 'The Salt Road', author: 'Anders Vale' };

function arabicVocalised() {
  const ch1 = `<h1>الفصل الأول. الفانوس</h1>
${paragraphs(20, arabicPassage, 1)}`;
  const ch2 = `<h1>الفصل الثاني. الرصيف</h1>
${paragraphs(20, arabicPassage, 21)}`;
  return epub({
    version: 3,
    identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e05',
    title: VOCALISED_ARABIC.title,
    creator: VOCALISED_ARABIC.author,
    lang: 'ar',
    direction: 'rtl',
    chapters: [
      { id: 'chapter-1', title: 'الفصل الأول. الفانوس', body: ch1, dir: 'rtl' },
      { id: 'chapter-2', title: 'الفصل الثاني. الرصيف', body: ch2, dir: 'rtl' },
    ],
    cover: png(60, 90, [62, 46, 94]),
  });
}

function saltRoad() {
  return epub({
    version: 3,
    identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e06',
    title: SALT_ROAD.title,
    creator: SALT_ROAD.author,
    lang: 'en',
    chapters: [
      { id: 'chapter-1', title: 'Chapter 1. The pans', body: `<h1>Chapter 1. The pans</h1>
${paragraphs(15, englishPassage, 300)}` },
      { id: 'chapter-2', title: 'Chapter 2. The causeway', body: `<h1>Chapter 2. The causeway</h1>
${paragraphs(15, englishPassage, 320)}` },
    ],
    cover: png(60, 90, [110, 98, 52]),
  });
}

/** Markers the hostile fixture tries to produce; a test that sees one has seen a script run. */
export const HOSTILE_MARKER = 'READNEST-HOSTILE-RAN';

function hostile() {
  const run = `console.log('${HOSTILE_MARKER}');try{parent.postMessage({type:'${HOSTILE_MARKER}'},'*')}catch(e){};try{fetch('http://127.0.0.1/api/books')}catch(e){}`;
  // Chapter 1 also spells remote references with backslashes (R-0006/F2), behind white space that trim() drops (R-0007/S1), in
  // SVG presentation attributes and animation values, and in a stylesheet link's imagesrcset and resource-hint rel (R-0007/S2).
  const body = `<h1 onclick="${run}">Chapter 1. A careful reader</h1>
<script type="text/javascript">${run}</script>
<script src="evil.js" type="text/javascript"></script>
${paragraphs(10, englishPassage, 300)}
<p onmouseover="${run}">Hover here.</p>
<p><a href="javascript:${run}">A javascript link</a> and <a href="vbscript:msgbox(1)">a vbscript link</a>.</p>
<p><a href="data:text/html;base64,PHNjcmlwdD5jb25zb2xlLmxvZygnUkVBRE5FU1QtSE9TVElMRS1SQU4nKTwvc2NyaXB0Pg==">A data link</a></p>
<p><img src="https://example.invalid/track.png" alt="remote"/><img src="//example.invalid/track2.png" alt="remote2"/></p>
<p><img src="\\\\example.invalid/back1.png" alt="backslash 1"/><img src="/\\example.invalid/back2.png" alt="backslash 2"/><img src="\\/example.invalid/back3.png" alt="backslash 3"/></p>
<p><img src="&#160;//example.invalid/nbsp.png" alt="white space 1"/><img src="&#x3000;https://example.invalid/ideographic.png" alt="white space 2"/><video poster="&#xFEFF;//example.invalid/bom.png"></video></p>
<p style='background: url("&#x2028;//example.invalid/separator.png")'>A remote background behind a line separator.</p>
<p><img src="data:image/png;base64,iVBORw0KGgo=" alt="an inline image, allowed"/></p>
<iframe src="data:text/html,%3Cscript%3Econsole.log('${HOSTILE_MARKER}')%3C/script%3E"></iframe>
<object data="evil.swf" type="application/x-shockwave-flash"></object>
<embed src="evil.swf"/>
<form action="https://example.invalid/collect"><input name="q"/></form>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="20" height="20"><script>${run}</script><a xlink:href="javascript:${run}"><rect width="20" height="20"/></a><animate attributeName="href" to="javascript:${run}"/><set attributeName="xlink:href" to="javascript:${run}"/><rect width="20" height="20" fill="url(https://example.invalid/paint.svg#p)"/><set attributeName="cursor" to="url(https://example.invalid/cursor.png), auto"/></svg>
<p style="background: url(https://example.invalid/bg.png)">Remote background.</p>
${paragraphs(10, englishPassage, 310)}`;
  const head = `<base href="https://example.invalid/"/>\n<meta http-equiv="refresh" content="0;url=https://example.invalid/"/>\n<link rel="stylesheet" href="https://example.invalid/remote.css"/>\n<link rel="stylesheet" href="\\\\example.invalid/back4.css"/>\n<link rel="stylesheet preconnect" href="&#160;//example.invalid/hint.css"/>\n<link rel="stylesheet preload" as="image" href="style.css" imagesrcset="https://example.invalid/preload.png 1x"/>\n<link rel="import" href="evil.html"/>\n<style>@import url("https://example.invalid/imported.css"); body { background-image: url(https://example.invalid/b.png); }</style>\n`;
  return epub({
    version: 3,
    identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e05',
    title: 'A Careful Reader',
    creator: LANTERN_CREATOR,
    lang: 'en',
    chapters: [
      { id: 'chapter-1', title: 'Chapter 1. A careful reader', body, head, prolog: '<?xml-stylesheet type="text/xsl" href="evil.xsl"?>\n' },
      {
        id: 'chapter-2',
        title: 'Chapter 2. Still careful',
        // An internal subset whose ATTLIST defaults a browser's XML parser would turn into handlers (R-0006/F1).
        body: `<p><img src="missing.png" alt=""/></p>
${paragraphs(20, englishPassage, 330)}`,
        prolog: `<!DOCTYPE html [<!ATTLIST img onerror CDATA "${run}"><!ATTLIST body onload CDATA "${run}"><!ATTLIST a href CDATA "javascript:${run}"><?xml-stylesheet type="text/xsl" href="evil.xsl"?>]>
`,
      },
    ],
    extra: [
      { name: 'evil.js', data: `${run}\n`, mediaType: 'application/javascript', id: 'evil-js' },
      { name: 'evil.xsl', data: '<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>\n', mediaType: 'application/xslt+xml', id: 'evil-xsl' },
      {
        name: 'images/evil.svg',
        data: `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" onload="${run}" width="10" height="10"><script>${run}</script><rect width="10" height="10"/></svg>\n`,
        mediaType: 'image/svg+xml',
        id: 'evil-svg',
      },
    ],
  });
}

const DRM_ENCRYPTION = `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <ds:KeyInfo><ds:RetrievalMethod URI="#key" Type="http://www.w3.org/2001/04/xmlenc#EncryptedKey"/></ds:KeyInfo>
    <enc:CipherData><enc:CipherReference URI="OEBPS/chapter-1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>
`;

const FONT_OBFUSCATION = `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/obfuscated.otf"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>
`;

function simpleChapters(start = 400) {
  return [{ id: 'chapter-1', title: 'Chapter 1', body: `<h1>Chapter 1</h1>\n${paragraphs(10, englishPassage, start)}` }];
}

function drmProtected() {
  return epub({ title: 'Locked Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(), encryptionXml: DRM_ENCRYPTION });
}

function rightsProtected() {
  return epub({ title: 'Rights Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(420), rightsXml: '<?xml version="1.0"?><rights xmlns="http://ns.adobe.com/adept"/>\n' });
}

function fontObfuscationOnly() {
  // The font's bytes stand in for an obfuscated font; nothing here needs it to render.
  const font = Buffer.from('OTTO readnest fixture: an obfuscated font stands here.', 'latin1');
  return epub({
    title: 'Obfuscated Font Lantern',
    creator: LANTERN_CREATOR,
    chapters: simpleChapters(440),
    encryptionXml: FONT_OBFUSCATION,
    extra: [{ name: 'fonts/obfuscated.otf', data: font, mediaType: 'font/otf', id: 'font' }],
  });
}

function fixedLayout() {
  return epub({ title: 'Picture Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(460), layout: 'pre-paginated' });
}

function traversal() {
  return epub({ title: 'Wandering Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(480), rawEntries: [{ name: '../escaped.xhtml', data: '<p>outside</p>\n' }] });
}

function backslashName() {
  return epub({ title: 'Backslash Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(500), rawEntries: [{ name: 'OEBPS\\..\\..\\escaped.txt', data: 'outside\n' }] });
}

function entityDeclaration() {
  return epub({
    title: 'Entity Lantern',
    creator: LANTERN_CREATOR,
    chapters: simpleChapters(520),
    opfProlog: '<!DOCTYPE package [ <!ENTITY lol "lol"> <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;"> ]>\n',
  });
}

function notAZip() {
  return Buffer.from('PK\u0003\u0004 this starts like a ZIP archive and then is only text written by the Readnest fixtures.\n', 'latin1');
}

function wrongMimetype() {
  return epub({ title: 'Wrong Kind Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(540), mimetype: 'application/zip' });
}

// ---------------------------------------------------------------------------------------------------------------
// TXT
// ---------------------------------------------------------------------------------------------------------------

/**
 * txt/arabic-sample.txt: M-0001's Arabic sample, its text unchanged, with ARABIC_DIACRITICS_PASSAGE as a last paragraph,
 * so offsets into the earlier text stay where they were. UTF-8, LF line ends, no BOM.
 */
function arabicSampleTxt() {
  const lines = [
    'المد الهادئ',
    '',
    'في كل صباح كان البحر ينحسر أبعد قليلا من اليوم السابق، وكانت مها تمشي خلفه على الرمل المبلل وحذاؤها في يدها.',
    '',
    'قيل لها إن الميناء سيمتلئ من جديد عند الظهر، فلم تمانع في الانتظار. تجادلت النوارس حول الأصداف، وشحب ضوء المصباح على الحاجز، وبدأ إبريق الشاي يغني في مكان ما خلف الكثبان.',
    '',
    'قال العبّار من دون أن يرفع عينيه عن حبله: «أنتِ مبكرة».',
    '',
    'قالت: «البحر أبكر مني».',
    '',
    'ضحك، ولم يتكلم أحدهما لبعض الوقت. وعاد الماء كما يعود دائما، من دون عجلة، يغطي آثار الأقدام واحدا بعد الآخر حتى صار الشاطئ أملس من جديد.',
    '',
    ARABIC_DIACRITICS_PASSAGE,
  ];
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

/**
 * txt/the-long-walk.txt: a TXT book long enough to read elsewhere in at every width (DES-0003 Behaviour 1: add a
 * bookmark, read on, Go to). Each paragraph is one line that starts `Passage N.`, so a passage can be named on screen.
 * UTF-8, LF line ends, no BOM.
 */
export const LONG_WALK_TXT = { title: 'The Long Walk', passages: 150 };

function longWalkTxt() {
  const lines = [LONG_WALK_TXT.title];
  for (let n = 1; n <= LONG_WALK_TXT.passages; n++) lines.push('', englishPassage(n));
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

// ---------------------------------------------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------------------------------------------

function pdfString(text) {
  return `(${text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;
}

/**
 * objects: array of { body: string|Buffer, stream?: Buffer } numbered from 1. The trailer gets `trailer` extra
 * entries. Returns the file with a correct cross-reference table.
 */
function pdfFile(objects, trailer) {
  const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let length = parts[0].length;
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(length);
    const chunks = [Buffer.from(`${index + 1} 0 obj\n`, 'latin1')];
    if (object.stream) {
      chunks.push(Buffer.from(`${object.body.replace('%LENGTH%', String(object.stream.length))}\nstream\n`, 'latin1'), object.stream, Buffer.from('\nendstream\n', 'latin1'));
    } else {
      chunks.push(Buffer.from(`${object.body}\n`, 'latin1'));
    }
    chunks.push(Buffer.from('endobj\n', 'latin1'));
    const buffer = Buffer.concat(chunks);
    parts.push(buffer);
    length += buffer.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n', ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} ${trailer} >>\nstartxref\n${length}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

const PDF_LINES = [
  'The river kept its own notebook in the reeds.',
  'Each morning the heron read the last page aloud.',
  'Nobody wrote in it, and yet every day it was longer.',
  'Ana took the ferry twice to be sure of the colour of the water.',
  'At the bend the current turned the pages for her.',
];

function textPageContent(pageNumber, heading) {
  const lines = [`BT /F1 20 Tf 72 740 Td ${pdfString(heading)} Tj ET`];
  for (let i = 0; i < 28; i++) {
    const text = `${pageNumber}.${i + 1} ${PDF_LINES[(pageNumber * 7 + i) % PDF_LINES.length]}`;
    lines.push(`BT /F1 11 Tf 72 ${700 - i * 22} Td ${pdfString(text)} Tj ET`);
  }
  return Buffer.from(lines.join('\n'), 'latin1');
}

export const RIVER_TITLE = 'The River Notebook';
export const RIVER_AUTHOR = 'Readnest fixture authors';
export const RIVER_PAGES = 3;
export const RIVER_OUTLINE = ['Chapter 1. The reeds', 'Chapter 2. The ferry', 'Chapter 3. The bend'];

function riverNotebook() {
  // 1 catalog, 2 pages, 3 font, 4 info, 5 outlines, 6-8 outline items, 9-11 pages, 12-14 contents
  const pageIds = [9, 10, 11];
  const objects = [
    { body: '<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R /PageMode /UseOutlines >>' },
    { body: `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${RIVER_PAGES} >>` },
    { body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
    { body: `<< /Title ${pdfString(RIVER_TITLE)} /Author ${pdfString(RIVER_AUTHOR)} /Producer (Readnest fixtures) >>` },
    { body: '<< /Type /Outlines /First 6 0 R /Last 8 0 R /Count 3 >>' },
    { body: `<< /Title ${pdfString(RIVER_OUTLINE[0])} /Parent 5 0 R /Next 7 0 R /Dest [9 0 R /XYZ 0 792 0] >>` },
    { body: `<< /Title ${pdfString(RIVER_OUTLINE[1])} /Parent 5 0 R /Prev 6 0 R /Next 8 0 R /Dest [10 0 R /XYZ 0 792 0] >>` },
    { body: `<< /Title ${pdfString(RIVER_OUTLINE[2])} /Parent 5 0 R /Prev 7 0 R /Dest [11 0 R /XYZ 0 792 0] >>` },
  ];
  for (let i = 0; i < RIVER_PAGES; i++) {
    objects.push({ body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${12 + i} 0 R >>` });
  }
  for (let i = 0; i < RIVER_PAGES; i++) {
    objects.push({ body: '<< /Length %LENGTH% >>', stream: textPageContent(i + 1, RIVER_OUTLINE[i]) });
  }
  return pdfFile(objects, '/Root 1 0 R /Info 4 0 R');
}

function grayImage(size, seed) {
  const pixels = Buffer.alloc(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) pixels[y * size + x] = (x * 3 + y * 5 + seed * 40) % 200 + 40;
  return pixels;
}

export const SCANNED_PAGES = 2;

function imageOnly() {
  // 1 catalog, 2 pages, 3 info, 4-5 pages, 6-7 contents, 8-9 images
  const objects = [
    { body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { body: '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>' },
    { body: `<< /Title ${pdfString('Pictures of the Weir')} /Producer (Readnest fixtures) >>` },
  ];
  for (let i = 0; i < SCANNED_PAGES; i++) {
    objects.push({ body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 ${8 + i} 0 R >> >> /Contents ${6 + i} 0 R >>` });
  }
  for (let i = 0; i < SCANNED_PAGES; i++) {
    objects.push({ body: '<< /Length %LENGTH% >>', stream: Buffer.from('q 468 0 0 648 72 72 cm /Im1 Do Q', 'latin1') });
  }
  for (let i = 0; i < SCANNED_PAGES; i++) {
    objects.push({ body: '<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length %LENGTH% >>', stream: grayImage(64, i) });
  }
  return pdfFile(objects, '/Root 1 0 R /Info 3 0 R');
}

// Standard security handler, revision 2 (40-bit RC4), PDF 1.7 section 7.6.3, so the file is genuinely encrypted.
const PASSWORD_PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');

function rc4(key, data) {
  try {
    const cipher = createCipheriv('rc4', key, null);
    return Buffer.concat([cipher.update(data), cipher.final()]);
  } catch {
    // OpenSSL 3 may not offer RC4 by default; the algorithm is short enough to write out.
    const s = Array.from({ length: 256 }, (_, i) => i);
    let j = 0;
    for (let i = 0; i < 256; i++) {
      j = (j + s[i] + key[i % key.length]) & 255;
      [s[i], s[j]] = [s[j], s[i]];
    }
    const out = Buffer.alloc(data.length);
    let i = 0;
    j = 0;
    for (let k = 0; k < data.length; k++) {
      i = (i + 1) & 255;
      j = (j + s[i]) & 255;
      [s[i], s[j]] = [s[j], s[i]];
      out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
    }
    return out;
  }
}

function padPassword(password) {
  return Buffer.concat([Buffer.from(password, 'latin1'), PASSWORD_PAD]).subarray(0, 32);
}

function encrypted() {
  const userPassword = 'readnest';
  const ownerPassword = 'fixture-owner';
  const permissions = -44; // print and copy refused
  const fileId = createHash('md5').update('readnest-encrypted-fixture').digest();
  const ownerKey = createHash('md5').update(padPassword(ownerPassword)).digest().subarray(0, 5);
  const O = rc4(ownerKey, padPassword(userPassword));
  const p = Buffer.alloc(4);
  p.writeInt32LE(permissions, 0);
  const key = createHash('md5').update(Buffer.concat([padPassword(userPassword), O, p, fileId])).digest().subarray(0, 5);
  const U = rc4(key, PASSWORD_PAD);
  const objectKey = (num) => {
    const extra = Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0]);
    return createHash('md5').update(Buffer.concat([key, extra])).digest().subarray(0, 10);
  };
  const hex = (buffer) => `<${buffer.toString('hex')}>`;
  const content = textPageContent(1, 'Locked river');
  const objects = [
    { body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>' },
    { body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    { body: '<< /Length %LENGTH% >>', stream: rc4(objectKey(5), content) },
    { body: `<< /Title ${hex(rc4(objectKey(6), Buffer.from('A Locked River', 'latin1')))} >>` },
    { body: `<< /Filter /Standard /V 1 /R 2 /O ${hex(O)} /U ${hex(U)} /P ${permissions} >>` },
  ];
  return pdfFile(objects, `/Root 1 0 R /Info 6 0 R /Encrypt 7 0 R /ID [${hex(fileId)} ${hex(fileId)}]`);
}

function corruptPdf() {
  const good = riverNotebook();
  // The header survives, the middle is cut out and the cross-reference table points into nothing.
  return Buffer.concat([good.subarray(0, 400), Buffer.from('\n%% the rest of this file was lost\n', 'latin1'), good.subarray(good.length - 60)]);
}

// ---------------------------------------------------------------------------------------------------------------
// Generated-on-demand files (too large or too hostile to commit)
// ---------------------------------------------------------------------------------------------------------------

/** An EPUB with one entry that inflates past the 64 MiB per-entry limit at a ratio far above 100. */
export function bombEpub() {
  // epub() stores every entry, so the large one is added deflated afterwards.
  const plain = epub({ title: 'Heavy Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(560) });
  const entries = readStoredZip(plain);
  entries.push({ name: 'OEBPS/images/zeros.bin', data: Buffer.alloc(65 * 1024 * 1024 + 1), method: 'deflate' });
  return zip(entries);
}

/** An EPUB with 10,001 entries (over the 10,000 limit). */
export function manyEntriesEpub() {
  const plain = epub({ title: 'Crowded Lantern', creator: LANTERN_CREATOR, chapters: simpleChapters(580) });
  const entries = readStoredZip(plain);
  for (let i = entries.length; i < 10_001; i++) entries.push({ name: `OEBPS/crowd/${String(i).padStart(5, '0')}.txt`, data: 'x' });
  return zip(entries);
}

/**
 * A valid EPUB whose preparation takes long: `chapters` XHTML documents (default 6,000, under the 10,000-entry
 * limit) of about 8 KB each, every one of which the worker must parse and sanitise. Used to see an import running
 * long enough to cancel it or interrupt it (AC-002-4). `seed` changes the bytes, so each call is a new book.
 */
export function heavyEpub(chapters = 6000, seed = 1) {
  const list = [];
  for (let i = 0; i < chapters; i++) {
    const first = seed * 100_000 + i * 40;
    list.push({ id: `c${String(i + 1).padStart(5, '0')}`, title: `Chapter ${i + 1}`, body: `<h1>Chapter ${i + 1}</h1>
${paragraphs(40, englishPassage, first)}` });
  }
  return epub({ identifier: `urn:uuid:5f0c1a52-6a77-4b1e-9b7a-${String(seed).padStart(12, '0')}`, title: `The Long Lantern Walk ${seed}`, creator: LANTERN_CREATOR, chapters: list });
}

/** Reads back the stored entries of a ZIP this file wrote (no compression, no data descriptors). */
function readStoredZip(buffer) {
  const entries = [];
  let at = 0;
  while (buffer.readUInt32LE(at) === 0x04034b50) {
    const size = buffer.readUInt32LE(at + 18);
    const nameLength = buffer.readUInt16LE(at + 26);
    const extraLength = buffer.readUInt16LE(at + 28);
    const name = buffer.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    const start = at + 30 + nameLength + extraLength;
    entries.push({ name, data: Buffer.from(buffer.subarray(start, start + size)) });
    at = start + size;
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------------------------
// The committed corpus
// ---------------------------------------------------------------------------------------------------------------

/** Every committed fixture with a builder: its path under web/tests/fixtures/ and its builder. The other two TXT files
 * are hand-written (M-0001). */
export const CORPUS = {
  'epub/the-lantern-walk.epub': lanternWalk,
  'epub/arabic-lantern.epub': arabicLantern,
  'epub/two-directions.epub': mixedDirection,
  'epub/no-metadata.epub': noMetadata,
  'epub/arabic-vocalised.epub': arabicVocalised,
  'epub/the-salt-road.epub': saltRoad,
  'epub/hostile-careful-reader.epub': hostile,
  'epub/font-obfuscation-only.epub': fontObfuscationOnly,
  'epub/rejected/drm-protected.epub': drmProtected,
  'epub/rejected/rights-protected.epub': rightsProtected,
  'epub/rejected/fixed-layout.epub': fixedLayout,
  'epub/rejected/traversal.epub': traversal,
  'epub/rejected/backslash-name.epub': backslashName,
  'epub/rejected/entity-declaration.epub': entityDeclaration,
  'epub/rejected/not-a-zip.epub': notAZip,
  'epub/rejected/wrong-mimetype.epub': wrongMimetype,
  'pdf/the-river-notebook.pdf': riverNotebook,
  'pdf/pictures-of-the-weir.pdf': imageOnly,
  'pdf/rejected/encrypted.pdf': encrypted,
  'pdf/rejected/corrupt.pdf': corruptPdf,
  'txt/arabic-sample.txt': arabicSampleTxt,
  'txt/the-long-walk.txt': longWalkTxt,
};

/** Builds every committed fixture into `root` (default: this folder) and returns the paths written. */
export function writeCorpus(root = HERE) {
  const written = [];
  for (const [relative, build] of Object.entries(CORPUS)) {
    const target = path.join(root, ...relative.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, build());
    written.push(relative);
  }
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const relative of writeCorpus()) console.log(`wrote tests/fixtures/${relative}`);
}
