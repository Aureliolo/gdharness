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
    .replaceAll('{{harness-count}}', String(HARNESSES.length))
    .replaceAll('{{home-count}}', String(counted((harness) => harness.scope === 'home')))
    .replaceAll('{{shared-skill-count}}', String(counted(readsSharedSkills)))
    .replaceAll('{{own-skill-count}}', String(counted((harness) => !readsSharedSkills(harness))))
    .replaceAll('{{mcp-json-count}}', String(counted((harness) => harness.file === '.mcp.json')))
    .replaceAll('{{harnesses}}', renderHarnesses())
    .replaceAll('{{picker}}', markup ? renderPicker() : renderPickerText())
    .replaceAll('{{flow}}', markup ? renderFlow() : renderFlowText());
}
