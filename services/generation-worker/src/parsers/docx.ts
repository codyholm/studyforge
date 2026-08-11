import { strFromU8, unzipSync } from 'fflate';

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function extractDocxText(bytes: Uint8Array): string {
  const files = unzipSync(bytes);
  const documentXml = files['word/document.xml'];

  if (!documentXml) {
    throw new Error('DOCX missing word/document.xml');
  }

  const xml = strFromU8(documentXml);
  const parts: string[] = [];
  const tokenPattern = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(?:tab)\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>/g;

  for (const match of xml.matchAll(tokenPattern)) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
      continue;
    }

    if (match[0] === '</w:p>') {
      parts.push('\n');
      continue;
    }

    if (match[0].startsWith('<w:tab')) {
      parts.push('\t');
      continue;
    }

    parts.push('\n');
  }

  return parts
    .join('')
    .replace(/[^\S\n\t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
