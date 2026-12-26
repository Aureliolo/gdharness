import { marked, type Tokens } from 'marked';
import { HeadingIds } from '../doc-slug.js';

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
      const label = rest.join(' ');
      const bar = label === '' ? '' : `<figcaption>${escaped(label)}</figcaption>`;
      codeBlocks.push(token.text);
      return `<figure class="code">${bar}<pre><code>${coloured(token.text, language)}</code></pre></figure>\n`;
    },
  },
});

function coloured(code: string, language: string): string {
  const text = escaped(code);
  if (language === 'json' || language === 'jsonc') {
    return text
      .replaceAll(/^(\s*)(\/\/.*)$/gm, '$1<i class="c">$2</i>')
      .replaceAll(/&quot;([^&]*?)&quot;(\s*:)/g, '<i class="k">&quot;$1&quot;</i>$2')
      .replaceAll(/:(\s*)&quot;([^&]*?)&quot;/g, ':$1<i class="s">&quot;$2&quot;</i>')
      .replaceAll(/\b(true|false|null|-?\d+(?:\.\d+)?)\b/g, '<i class="n">$1</i>');
  }
  if (language === 'bash' || language === 'sh') {
    return text
      .replaceAll(/(^|\s)(#.*)$/gm, '$1<i class="c">$2</i>')
      .replaceAll(/(^|\n)([a-z][\w.-]*)/g, '$1<i class="k">$2</i>')
      .replaceAll(/(\s)(--?[a-z][\w-]*)/g, '$1<i class="n">$2</i>');
  }
  return text;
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
