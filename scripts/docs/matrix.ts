import { marked, type Tokens } from 'marked';

const OURS = 'gdharness';

const MARKS = [
  { sign: '✅', mark: 'yes', said: 'Yes' },
  { sign: '🟡', mark: 'partly', said: 'Partly' },
  { sign: '❌', mark: 'no', said: 'No' },
  { sign: '?', mark: 'unknown', said: 'Unclear' },
] as const;

type Mark = (typeof MARKS)[number];

interface Cell {
  readonly mark: Mark | undefined;
  readonly words: string;
}

interface Column {
  readonly name: string;
  readonly heading: string;
}

interface Row {
  readonly label: string;
  readonly cells: readonly Cell[];
}

export interface Matrix {
  readonly corner: string;
  readonly columns: readonly Column[];
  readonly rows: readonly Row[];
}

function cellOf(text: string): Cell {
  const mark = MARKS.find(({ sign }) => text.startsWith(sign));
  return { mark, words: mark === undefined ? text : text.slice(mark.sign.length).trim() };
}

function nameOf(heading: string): string {
  return /\[([^\]]*)\]/.exec(heading)?.[1] ?? heading.replaceAll('**', '');
}

export function matrixOf(table: Tokens.Table): Matrix | undefined {
  const rows = table.rows.map(([label, ...cells]) => ({
    label: label?.text ?? '',
    cells: cells.map((cell) => cellOf(cell.text)),
  }));
  if (!rows.some((row) => row.cells.some((cell) => cell.mark !== undefined))) {
    return undefined;
  }
  const [corner, ...headings] = table.header;
  return {
    corner: corner?.text ?? '',
    columns: headings.map((heading) => ({ name: nameOf(heading.text), heading: heading.text })),
    rows,
  };
}

function inline(text: string): string {
  return marked.parseInline(text, { async: false });
}

function breakable(html: string): string {
  return html.replace(/>[^<]*/g, (text) => text.replaceAll('/', '/<wbr>'));
}

function sizedImages(html: string): string {
  return html.replaceAll('<img ', '<img width="72" height="20" loading="lazy" ');
}

function renderCell(cell: Cell, ours: boolean): string {
  const classes = [cell.mark?.mark, ours ? 'us' : undefined].filter((name) => name !== undefined);
  const mark =
    cell.mark === undefined
      ? ''
      : `<span class="mark" aria-hidden="true"></span><span class="word">${cell.mark.said}</span>`;
  const words = cell.words === '' ? '' : `<span class="say">${inline(cell.words)}</span>`;
  return `<td class="${classes.join(' ')}">${mark}${words}</td>`;
}

function isPart(row: Row): boolean {
  return row.cells.every((cell) => cell.mark === undefined && cell.words === '');
}

export function renderMatrix(matrix: Matrix, label: string): string {
  const ours = matrix.columns.map((column) => column.name === OURS);
  const heads = matrix.columns.map(
    (column, index) =>
      `<th scope="col"${ours[index] === true ? ' class="us"' : ''}>${sizedImages(breakable(`>${inline(column.heading.replaceAll('**', ''))}`).slice(1))}</th>`,
  );
  const rows = matrix.rows.map(
    (row) =>
      `<tr${isPart(row) ? ' class="part"' : ''}><th scope="row">${inline(row.label)}</th>${row.cells.map((cell, index) => renderCell(cell, ours[index] === true)).join('')}</tr>`,
  );
  return [
    `<div class="matrix-frame" style="--columns:${matrix.columns.length}">`,
    `<p class="hint" aria-hidden="true">Scroll sideways to see all ${matrix.columns.length} servers</p>`,
    '<div class="matrix-edge">',
    `<div class="matrix" tabindex="0" role="region" aria-label="${label}">`,
    `<table class="features"><thead><tr><th scope="col">${inline(matrix.corner)}</th>${heads.join('')}</tr></thead>`,
    `<tbody>${rows.join('')}</tbody></table>`,
    '</div></div></div>\n',
  ].join('');
}

export interface Common {
  readonly label: string;
  readonly of: readonly string[];
  readonly needs: 'any' | 'all';
}

function joined(cells: readonly Cell[], needs: Common['needs']): Cell {
  const [only] = cells;
  if (only !== undefined && cells.length === 1) {
    return only;
  }
  const marks = cells.map((cell) => cell.mark?.mark);
  const whole = needs === 'any' ? marks.includes('yes') : marks.every((mark) => mark === 'yes');
  const short = marks.includes('yes') || marks.includes('partly') ? 'partly' : 'no';
  const rest = short === 'no' && marks.includes('unknown') ? 'unknown' : short;
  const said = whole ? 'yes' : rest;
  return { mark: MARKS.find(({ mark }) => mark === said), words: '' };
}

function scoreOf(cells: readonly (Cell | undefined)[]): number {
  return cells.reduce((sum, cell) => {
    if (cell?.mark?.mark === 'yes') {
      return sum + 2;
    }
    return cell?.mark?.mark === 'partly' ? sum + 1 : sum;
  }, 0);
}

export function commonOf(matrix: Matrix, common: readonly Common[], rivals: number): Matrix {
  const ours = matrix.columns.findIndex((column) => column.name === OURS);
  const others = matrix.columns.map((_, index) => index).filter((index) => index !== ours);
  const rows = common.map(({ label, of, needs }) => {
    const found = of.map((name) => {
      const row = matrix.rows.find((candidate) => candidate.label === name);
      if (row === undefined) {
        throw new Error(`docs/compare.md has no row "${name}"`);
      }
      return row;
    });
    const cells = matrix.columns.map((_, index) =>
      joined(
        found.flatMap((row) => row.cells[index] ?? []),
        needs,
      ),
    );
    return { label, cells };
  });
  const spread = (row: Row): number => scoreOf(others.map((index) => row.cells[index]));
  const kept = [ours, ...others.slice(0, rivals)].filter((index) => index >= 0);
  return {
    corner: matrix.corner,
    columns: kept.flatMap((index) => matrix.columns[index] ?? []),
    rows: rows
      .toSorted((left, right) => spread(right) - spread(left))
      .map((row) => ({ label: row.label, cells: kept.flatMap((index) => row.cells[index] ?? []) })),
  };
}
