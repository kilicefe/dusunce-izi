export function parseRosterCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const delimiter = text.split('\n', 1)[0].includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let quoted = false;
  let closed = false;
  let field = '';
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? '\n';
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === delimiter || ch === '\n') {
      row.push(field.trim());
      field = '';
      closed = false;
      if (ch === '\n') {
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else if (ch === '"' && !field.trim() && !closed) {
      quoted = true;
      field = '';
    } else if (ch === '"' || (closed && ch.trim())) throw new Error('INVALID_CSV');
    else field += ch;
  }
  if (quoted) throw new Error('INVALID_CSV');
  return rows;
}
