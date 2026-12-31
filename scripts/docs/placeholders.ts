import { readFileSync } from 'node:fs';
import { HARNESSES, type Harness } from '../../src/harnesses.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { TOOL_SPECS } from '../../src/tool-definitions.js';
import {
  renderFlow,
  renderFlowText,
  renderHarnesses,
  renderPicker,
  renderPickerText,
} from './setup-blocks.js';

export const TOOL_COUNT = String(TOOL_SPECS.length);

function serverCount(): string {
  const header = readFileSync('docs/compare.md', 'utf8')
    .split(/\r?\n/)
    .find((line) => line.startsWith('| Feature'));
  return String((header?.split('|').length ?? 3) - 3);
}

function marksShort(label: string): string {
  const row = readFileSync('docs/compare.md', 'utf8')
    .split(/\r?\n/)
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .find((cells) => cells[1] === label);
  if (row === undefined) {
    throw new Error(`docs/compare.md has no row "${label}"`);
  }
  return String(row.slice(3, -1).filter((cell) => cell.startsWith('❌') || cell.startsWith('🟡')).length);
}

function readsSharedSkills(harness: Harness): boolean {
  return harness.skills === undefined || harness.skills.shared;
}

function counted(fits: (harness: Harness) => boolean): number {
  return HARNESSES.filter(fits).length;
}

export function filled(text: string, markup = true): string {
  return text
    .replaceAll('{{version}}', SERVER_VERSION)
    .replaceAll('{{tools}}', TOOL_COUNT)
    .replaceAll('{{servers}}', serverCount())
    .replaceAll('{{others}}', String(Number(serverCount()) - 1))
    .replace(/\{\{short:([^}]+)\}\}/g, (_, label: string) => marksShort(label))
    .replaceAll('{{harness-count}}', String(HARNESSES.length))
    .replaceAll('{{home-count}}', String(counted((harness) => harness.scope === 'home')))
    .replaceAll('{{shared-skill-count}}', String(counted(readsSharedSkills)))
    .replaceAll('{{own-skill-count}}', String(counted((harness) => !readsSharedSkills(harness))))
    .replaceAll('{{mcp-json-count}}', String(counted((harness) => harness.file === '.mcp.json')))
    .replaceAll('{{harnesses}}', renderHarnesses())
    .replaceAll('{{picker}}', markup ? renderPicker() : renderPickerText())
    .replaceAll('{{flow}}', markup ? renderFlow() : renderFlowText());
}
