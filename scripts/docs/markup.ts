import { marked, type Tokens } from 'marked';
import { HeadingIds } from '../doc-slug.js';
import { matrixOf, renderMatrix } from './matrix.js';

export const codeBlocks: string[] = [];

export function codeText(text: string): string {
  codeBlocks.push(text);
  return escaped(text);
}

let pageIds = new HeadingIds();

marked.use({
  renderer: {
    heading(this: { parser: { parseInline: (tokens: Tokens.Generic[]) => string } }, token: Tokens.Heading) {
      const text = this.parser.parseInline(token.tokens);
      return `<h${token.depth} id="${pageIds.next(text)}">${text}</h${token.depth}>\n`;
    },
    code(token: Tokens.Code) {
      const [language = '', ...rest] = (token.lang ?? '').split(' ');
      codeBlocks.push(token.text);
      return `${figure(token.text, language, rest.join(' '))}\n`;
    },
    table(token: Tokens.Table) {
      const matrix = matrixOf(token);
      return matrix === undefined ? false : renderMatrix(matrix, 'Feature comparison');
    },
  },
});

export function figure(code: string, language: string, label = ''): string {
  const bar = label === '' ? '' : `<figcaption>${escaped(label)}</figcaption>`;
  const one = code.trimEnd().includes('\n') ? '' : ' one';
  const prose = language === 'text' && label !== '' ? ' prompt' : '';
  return `<figure class="code${one}${prose}">${bar}<pre tabindex="0"><code>${coloured(code, language)}</code></pre></figure>`;
}

const SYNTAX: Readonly<Record<string, RegExp>> = {
  json: /(?<c>\/\/.*$)|(?<k>"(?:[^"\\\n]|\\.)*"(?=\s*:))|(?<s>"(?:[^"\\\n]|\\.)*")|(?<n>\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?\b)/gm,
  bash: /(?<c>(?<=^|\s)#.*$)|(?<k>^[a-z][\w.-]*)|(?<n>(?<=\s)--?[a-z][\w-]*)/gm,
  gdscript:
    /(?<c>#.*$)|(?<s>"(?:[^"\\\n]|\\.)*")|(?<k>\b(?:class_name|extends|var|func|if|return|true|false)\b)|(?<n>\b\d+\b)/gm,
};

const ALIASES: Readonly<Record<string, string>> = { jsonc: 'json', sh: 'bash' };

export function coloured(code: string, language: string): string {
  const syntax = SYNTAX[ALIASES[language] ?? language];
  if (syntax === undefined) {
    return escaped(code);
  }
  let text = '';
  let from = 0;
  for (const match of code.matchAll(syntax)) {
    const kind = Object.entries(match.groups ?? {}).find(([, found]) => Boolean(found))?.[0] ?? '';
    text += `${escaped(code.slice(from, match.index))}<i class="${kind}">${escaped(match[0])}</i>`;
    from = match.index + match[0].length;
  }
  return text + escaped(code.slice(from));
}

export function escaped(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function restartHeadingIds(): void {
  pageIds = new HeadingIds();
}
