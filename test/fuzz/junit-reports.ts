import assert from 'node:assert/strict';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { parseJUnit } from '../../src/junit.js';
import { MalformedReportError } from '../../src/junit-xml.js';
import { hasControlCharacter } from './game-log.js';

const xmlText = fc
  .string({ unit: 'grapheme', maxLength: 30 })
  .filter((text) => !hasControlCharacter(text, [0x09, 0x0a, 0x0d]) && text.trim() === text);

const reportCase = fc.record({
  name: xmlText.filter((name) => name !== ''),
  status: fc.constantFrom('passed', 'failed', 'error', 'skipped'),
  message: xmlText,
  detail: xmlText,
  time: fc
    .float({ min: 0, max: 10, noNaN: true, noDefaultInfinity: true })
    .map((seconds) => Number(seconds.toFixed(3))),
});
const reportSuite = fc.record({
  name: fc.stringMatching(/^[a-z_][a-z0-9_]{0,15}$/),
  cases: fc.array(reportCase, { maxLength: 6 }),
});

function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
}

function body(value: string, cdata: boolean): string {
  if (cdata && !value.includes(']]>')) {
    return `<![CDATA[${value}]]>`;
  }
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export async function reportsRoundTrip(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(reportSuite, { minLength: 1, maxLength: 4 }), fc.boolean(), (suites, cdata) => {
      const xml = [
        '<?xml version="1.0" encoding="UTF-8" ?>',
        '<testsuites>',
        ...suites.flatMap((suite) => [
          `<testsuite name="${suite.name}" package="test" tests="${suite.cases.length}" time="1.5">`,
          ...suite.cases.flatMap((entry) => {
            const outcome =
              entry.status === 'passed'
                ? ''
                : `<${entry.status === 'failed' ? 'failure' : entry.status} message="${attribute(entry.message)}">${body(entry.detail, cdata)}</${entry.status === 'failed' ? 'failure' : entry.status}>`;
            return [`<testcase name="${attribute(entry.name)}" time="${entry.time}">${outcome}</testcase>`];
          }),
          '</testsuite>',
        ]),
        '</testsuites>',
      ].join('\n');

      const report = parseJUnit(xml);
      assert.deepEqual(
        report.suites.map((suite) => ({
          name: suite.name,
          cases: suite.cases.map((entry) => ({
            name: entry.name,
            status: entry.status,
            message: entry.message,
            detail: entry.detail,
            time: entry.time,
          })),
        })),
        suites
          .toSorted((a, b) => {
            const [left, right] = [`res://test/${a.name}.gd`, `res://test/${b.name}.gd`];
            return left < right ? -1 : left > right ? 1 : 0;
          })
          .map((suite) => ({
            name: suite.name,
            cases: suite.cases.map((entry) => ({
              name: entry.name,
              status: entry.status,
              message: entry.status === 'passed' ? null : entry.message,
              detail: entry.status === 'passed' || entry.detail === '' ? null : entry.detail,
              time: entry.time,
            })),
          })),
      );
      assert.equal(
        report.tests,
        suites.reduce((sum, suite) => sum + suite.cases.length, 0),
      );
      assert.equal(report.time, suites.length * 1.5);
    }),
    { numRuns: 300 },
  );
}

export async function junkIsNeverAReport(): Promise<void> {
  await fc.assert(
    fc.property(fc.string({ unit: 'binary', maxLength: 200 }), (text) => {
      try {
        const report = parseJUnit(text);
        assert.ok(/<testsuites?[\s/>]/.test(text), `read a report out of ${JSON.stringify(text)}`);
        assert.ok(report.suites.every((suite) => suite.cases.length === 0 || text.includes('<testcase')));
      } catch (error) {
        assert.ok(
          error instanceof MalformedReportError,
          `only MalformedReportError may escape, not ${String(error)}`,
        );
      }
    }),
    { numRuns: 1000 },
  );
  await fc.assert(
    fc.property(
      fc.string({ maxLength: 80 }).filter((text) => !text.includes('<') && !text.includes('&')),
      (inner) => {
        const report = parseJUnit(
          `<testsuites><testsuite name="s" package="t">${inner}</testsuite></testsuites>`,
        );
        assert.deepEqual(
          report.suites.map((suite) => [suite.name, suite.path, suite.cases.length]),
          [['s', 'res://t/s.gd', 0]],
        );
      },
    ),
    { numRuns: 200 },
  );
}
