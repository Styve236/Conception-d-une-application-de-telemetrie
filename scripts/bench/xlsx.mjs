// ============================================================================
// Ecriture d'un classeur Excel (.xlsx) SANS dependance npm.
// ----------------------------------------------------------------------------
// Le format xlsx est une archive ZIP de documents XML (OOXML, ECMA-376).
// Pour rester reproductible hors-ligne (aucun `npm install`), on implemente :
//   - le CRC32 et l'en-tete ZIP en mode "store" (aucune compression) ;
//   - les parties minimales : [Content_Types], workbook, rels, styles, sheets.
// Les cellules utilisees sont soit des nombres (<v>), soit des chaines
// inline (<is><t>) : cela evite la table de chaines partagees et simplifie
// la lecture par Excel, LibreOffice et les outils de tableau de bord.
//
// References : ECMA-376 Part 1 (Office Open XML), RFC 1952 (ZIP).
// ============================================================================
import { writeFileSync } from 'node:fs';

// --- CRC32 (IEEE 802.3, poly 0xEDB88320) ------------------------------------
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buffer) {
  let c = 0xFFFFFFFF;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** Echappement XML des texte (attributs et noeuds). */
function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Reference Excel d'une colonne : 0 -> A, 25 -> Z, 26 -> AA. */
function columnName(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** Horodatage DOS (1980-01-01 minimum) pour les en-tetes ZIP. */
const now = new Date();
const DOS_TIME = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5)
  | ((Math.floor(now.getSeconds() / 2)) & 31);
const DOS_DATE = (((now.getFullYear() - 1980) & 127) << 9)
  | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);

function localHeader(nameBuffer, size, crc) {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034B50, 0);   // signature
  h.writeUInt16LE(20, 4);           // version needed
  h.writeUInt16LE(0x0800, 6);       //=utf-8
  h.writeUInt16LE(0, 8);            // methode 0 = store
  h.writeUInt16LE(DOS_TIME, 10);
  h.writeUInt16LE(DOS_DATE, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(size, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(nameBuffer.length, 26);
  h.writeUInt16LE(0, 28);
  return h;
}

function centralHeader(nameBuffer, size, crc, offset) {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014B50, 0);
  h.writeUInt16LE(20, 4);           // version faite par
  h.writeUInt16LE(20, 6);           // version needed
  h.writeUInt16LE(0x0800, 8);
  h.writeUInt16LE(0, 10);           // store
  h.writeUInt16LE(DOS_TIME, 12);
  h.writeUInt16LE(DOS_DATE, 14);
  h.writeUInt32LE(crc, 16);
  h.writeUInt32LE(size, 20);
  h.writeUInt32LE(size, 24);
  h.writeUInt16LE(nameBuffer.length, 28);
  h.writeUInt16LE(0, 30);           // extra
  h.writeUInt16LE(0, 32);           // commentaire
  h.writeUInt16LE(0, 34);           // disque
  h.writeUInt16LE(0, 36);           // attributs internes
  h.writeUInt32LE(0, 38);           // attributs externes
  h.writeUInt32LE(offset, 42);      // offset de l'en-tete local
  // Le nom DOIT suivre l'en-tete fixe dans le repertoire central, sinon les
  // lecteurs ZIP (Excel, .NET, unzip) ne trouvent aucune entree.
  return Buffer.concat([h, nameBuffer]);
}

/** Assemble une archive ZIP a partir d'une liste {name, data}. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const lh = localHeader(nameBuffer, data.length, crc);
    locals.push(lh, nameBuffer, data);
    centrals.push(centralHeader(nameBuffer, data.length, crc, offset));
    offset += lh.length + nameBuffer.length + data.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054B50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, central, eocd]);
}

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** Une feuille = tableau de lignes, premiere ligne = en-tete (gras). */
function sheetXml(rows) {
  const out = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<worksheet xmlns="${NS}">`,
    '<cols><col min="1" max="40" width="19" customWidth="1"/></cols>',
    '<sheetData>',
  ];
  rows.forEach((row, ri) => {
    out.push(`<row r="${ri + 1}">`);
    row.forEach((cell, ci) => {
      const ref = `${columnName(ci)}${ri + 1}`;
      const style = ri === 0 ? ' s="1"' : '';
      if (cell === null || cell === undefined || cell === '') {
        out.push(`<c r="${ref}"${style}/>`);
      } else if (typeof cell === 'number' && Number.isFinite(cell)) {
        out.push(`<c r="${ref}"${style}><v>${cell}</v></c>`);
      } else {
        out.push(`<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${esc(cell)}</t></is></c>`);
      }
    });
    out.push('</row>');
  });
  out.push('</sheetData></worksheet>');
  return Buffer.from(out.join(''), 'utf8');
}

function workbookXml(sheets) {
  const tags = sheets.map((s, i) =>
    `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="${NS}" xmlns:r="${REL_NS}"><sheets>${tags}</sheets></workbook>`,
    'utf8',
  );
}

function workbookRels(sheets) {
  const rels = sheets.map((_s, i) =>
    `<Relationship Id="rId${i + 1}" ` +
    `Type="${REL_NS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    'utf8',
  );
}

function rootRels() {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`,
    'utf8',
  );
}

function contentTypes(sheets) {
  const overrides = sheets.map((_s, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ` +
    `ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ` +
    `ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    overrides +
    `<Override PartName="/xl/styles.xml" ` +
    `ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`,
    'utf8',
  );
}

function stylesXml() {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="${NS}">` +
    `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="2"><fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
    `</cellXfs></styleSheet>`,
    'utf8',
  );
}

/**
 * Ecrit un classeur Excel.
 * @param {string} filePath chemin du .xlsx
 * @param {{name: string, rows: (string|number|null)[][]}[]} sheets feuilles
 */
export function writeXlsx(filePath, sheets) {
  if (!sheets.length) throw new Error('writeXlsx: aucune feuille');
  const entries = [
    { name: '[Content_Types].xml', data: contentTypes(sheets) },
    { name: '_rels/.rels', data: rootRels() },
    { name: 'xl/workbook.xml', data: workbookXml(sheets) },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels(sheets) },
    { name: 'xl/styles.xml', data: stylesXml() },
  ];
  sheets.forEach((s, i) => {
    entries.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows) });
  });
  writeFileSync(filePath, zip(entries));
}
