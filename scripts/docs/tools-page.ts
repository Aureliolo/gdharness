import { requiredSetsSaid, TOOL_SPECS } from '../../src/tool-definitions.js';
import { argumentShape, SHARED_PARAGRAPHS } from '../../src/tool-reference.js';
import { codeText, escaped, figure } from './markup.js';

const EXAMPLE_CALL = `project_settings {
  "projectPath": "/home/you/game",
  "op": "set",
  "setting": "display/window/size/viewport_width",
  "value": 1280
}

{
  "setting_path": "display/window/size/viewport_width",
  "old_value": 1152,
  "new_value": 1280,
  "was_new": false,
  "saved": true
}
`;

export function renderTools(): string {
  const parts: string[] = [
    '<h1>Tools</h1>\n',
    `<p class="lede">${TOOL_SPECS.length} tools, named <code>domain_verb</code>. A tool that does several `,
    'related things takes an <code>op</code>. An unknown op or argument is refused with the valid set ',
    'listed. Generated from the server.</p>\n',
    '<h2 id="a-call-and-its-answer">A call and its answer</h2>\n',
    `${exampleFigure()}\n`,
    '<p><code>new_value</code> is read from the engine after the write. Engine stderr comes back ',
    'under <code>engine_messages</code>. Every call takes <code>projectPath</code>, except the ',
    '<code>runtime_*</code> and <code>debug_*</code> tools, where it picks between running games.</p>\n',
  ];

  const family = (name: string): string => name.split('_')[0] ?? name;
  let current = '';
  for (const tool of TOOL_SPECS) {
    if (family(tool.name) !== current) {
      current = family(tool.name);
      parts.push(`<h2 id="${current}">${escaped(current)}</h2>\n`);
    }

    parts.push(
      `<section class="tool" id="${escaped(tool.name)}">\n`,
      `<h3><code>${escaped(tool.name)}</code></h3>\n`,
    );
    if (tool.description !== '') {
      parts.push(`<p>${escaped(tool.description)}</p>\n`);
    }
    parts.push(renderOperations(tool), renderArguments(tool));
    const answer = tool.answer.split('\n\n').filter((paragraph) => paragraph !== '');
    const shared = SHARED_PARAGRAPHS.filter(({ text }) => `${tool.description}${tool.answer}`.includes(text));
    const paragraphs = [...answer, ...shared.map(({ detail }) => detail)];
    if (paragraphs.length > 0) {
      parts.push(
        '<details class="answer"><summary>What it answers</summary>\n',
        ...paragraphs.map((paragraph) => `<p>${escaped(paragraph)}</p>\n`),
        '</details>\n',
      );
    }
    parts.push('</section>\n');
  }
  return parts.join('');
}

function exampleFigure(): string {
  codeText(EXAMPLE_CALL);
  return figure(EXAMPLE_CALL.trimEnd(), 'json');
}

type ToolSpec = (typeof TOOL_SPECS)[number];

function renderOperations(tool: ToolSpec): string {
  const operations = Object.entries(tool.operations ?? {});
  if (operations.length === 0) {
    return tool.requires.length > 0
      ? `<p class="needs">Needs ${tool.requires.map((name) => `<code>${escaped(name)}</code>`).join(', ')}.</p>\n`
      : '';
  }
  const rows = operations.map(([op, spec]) => {
    const coded = (name: string): string => `<code>${escaped(name)}</code>`;
    const needs = [
      ...[...tool.requires, ...spec.requires].map(coded),
      ...(spec.requiresOneOf === undefined ? [] : [requiredSetsSaid(spec.requiresOneOf, coded)]),
    ];
    const isDefault = tool.defaultOperation === op ? ' <span class="tag">default</span>' : '';
    return (
      `<tr><td><code>${escaped(op)}</code>${isDefault}</td><td>${escaped(spec.summary)}</td>` +
      `<td>${needs.join(' ') || '<span class="none">nothing</span>'}</td></tr>\n`
    );
  });
  return [
    '<table><thead><tr><th>op</th><th>what it does</th><th>needs</th></tr></thead><tbody>\n',
    ...rows,
    '</tbody></table>\n',
  ].join('');
}

function renderArguments(tool: ToolSpec): string {
  const parameters = Object.entries(tool.parameters).filter(([name]) => name !== 'projectPath');
  if (parameters.length === 0) {
    return '';
  }
  const rows = parameters.map(([name, schema]) => {
    const type = argumentShape(schema);
    const note = typeof schema['description'] === 'string' ? schema['description'] : '';
    return (
      `<dt><code>${escaped(name)}</code> <span class="type">${escaped(type)}</span></dt>` +
      `<dd>${escaped(note)}</dd>\n`
    );
  });
  return ['<details><summary>Arguments</summary>\n<dl class="args">\n', ...rows, '</dl>\n</details>\n'].join(
    '',
  );
}
