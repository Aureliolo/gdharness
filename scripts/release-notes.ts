/**
 * The changelog half of a release's notes, split by whether an entry reaches the reader's machine.
 *
 * The split is computed from the files each pull request touched, not from a title or label.
 * Dependency updates stay in. The version-bump pull request is dropped through `IS_THE_RELEASE_ITSELF`.
 */

import { isRecord } from '../src/records.js';
import { isNewer } from '../src/update-check.js';

function version(tag: string): string {
  return tag.startsWith('v') ? tag.slice(1) : tag;
}

/** Everything `package.json`'s `files` ships, plus what decides how the bundle is built. */
const SHIPPED = [
  'src/',
  'package.json',
  'README.md',
  'LICENSE',
  // Not shipped itself, but it is what assembles the thing that is.
  'scripts/build-release.ts',
];

/** The label `release-prepare.yml` puts on the pull request that only raises the version. */
const IS_THE_RELEASE_ITSELF = 'release';

/** Whether a change reaches somebody who installs this. One shipped file is enough. */
export function shipsToUsers(files: readonly string[]): boolean {
  return files.some((file) =>
    SHIPPED.some((shipped) => (shipped.endsWith('/') ? file.startsWith(shipped) : file === shipped)),
  );
}

interface Entry {
  readonly number: number;
  readonly title: string;
  readonly author: string;
  readonly ships: boolean;
}

export function renderNotes(entries: readonly Entry[], repository: string, from: string, to: string): string {
  const lines = ["## What's Changed", ''];
  const sections: readonly [string, boolean][] = [
    ['In what you install', true],
    ['Repository only: tests, docs, CI', false],
  ];
  for (const [heading, ships] of sections) {
    const listed = entries.filter((entry) => entry.ships === ships);
    if (listed.length === 0) {
      continue;
    }
    lines.push(`### ${heading}`, '');
    for (const entry of listed) {
      lines.push(
        `* ${entry.title} by @${entry.author} in https://github.com/${repository}/pull/${entry.number}`,
      );
    }
    lines.push('');
  }
  lines.push(`**Full Changelog**: https://github.com/${repository}/compare/${from}...${to}`);
  return `${lines.join('\n')}\n`;
}

export function pullRequestNumbers(subjects: readonly string[]): readonly number[] {
  const seen = new Set<number>();
  for (const subject of subjects) {
    const match = /\(#(\d+)\)\s*$/.exec(subject.split('\n')[0] ?? '');
    if (match?.[1] !== undefined) {
      seen.add(Number(match[1]));
    }
  }
  return [...seen];
}

/**
 * The commit in `history` whose subject is `subject`, newest first, so a release's own commit can
 * be found on a history rewritten under it. The tags up to 1.3.6 point into a history no later tag
 * descends from, and the rewrite kept every subject.
 */
export function counterpart(
  subject: string,
  history: readonly { readonly sha: string; readonly message: string }[],
): string | undefined {
  return history.find((entry) => entry.message.split('\n')[0] === subject)?.sha;
}

async function gh(path: string): Promise<unknown> {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(process.env['GH_TOKEN'] === undefined
        ? {}
        : { authorization: `Bearer ${process.env['GH_TOKEN']}` }),
    },
  });
  if (!response.ok) {
    throw new Error(`GET ${path} answered ${response.status} ${response.statusText}`);
  }
  const answered: unknown = await response.json();
  return answered;
}

function field(value: unknown, key: string, what: string): unknown {
  if (!isRecord(value)) {
    throw new Error(`GitHub answered ${what} with something other than an object.`);
  }
  return value[key];
}

function text(value: unknown, key: string, what: string): string {
  const found = field(value, key, what);
  if (typeof found !== 'string') {
    throw new Error(`GitHub answered ${what} without a string ${key}.`);
  }
  return found;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`GitHub answered ${what} with something other than a list.`);
  }
  return value;
}

function messagesOf(listed: unknown, what: string): string[] {
  return list(listed, what).map((entry) => text(field(entry, 'commit', what), 'message', what));
}

async function main(): Promise<void> {
  const tag = process.argv[2];
  const repository = process.env['GITHUB_REPOSITORY'];
  if (tag === undefined || repository === undefined) {
    throw new Error('Usage: bun scripts/release-notes.ts <tag>, with GITHUB_REPOSITORY set.');
  }

  // The releases list, since tags come back out of order. Take the newest release below this tag, not
  // the newest that is not it: for an already published tag the latter compares against something
  // newer, and the notes say nothing changed.
  const releases = list(await gh(`repos/${repository}/releases?per_page=30`), 'the releases');
  const previous = releases
    .map((release) => text(release, 'tag_name', 'a release'))
    .filter((name) => isNewer(version(tag), version(name)))
    .toSorted((left, right) => (isNewer(version(left), version(right)) ? -1 : 1))
    .at(0);
  if (previous === undefined) {
    throw new Error(`No release older than ${tag} to compare against.`);
  }

  let from = previous;
  let compared = await gh(`repos/${repository}/compare/${previous}...${tag}`);
  if (text(compared, 'status', 'the comparison') === 'diverged') {
    const tagged = await gh(`repos/${repository}/commits/${previous}`);
    const subject =
      text(field(tagged, 'commit', 'the tagged commit'), 'message', 'the tagged commit').split('\n')[0] ?? '';
    const history = list(await gh(`repos/${repository}/commits?sha=${tag}&per_page=100`), 'the history');
    const found = counterpart(
      subject,
      history.map((entry) => ({
        sha: text(entry, 'sha', 'a commit'),
        message: text(field(entry, 'commit', 'a commit'), 'message', 'a commit'),
      })),
    );
    if (found === undefined) {
      throw new Error(
        `${tag} does not descend from ${previous}, and none of its last 100 commits is "${subject}".`,
      );
    }
    from = found;
    compared = await gh(`repos/${repository}/compare/${from}...${tag}`);
  }
  const numbers = pullRequestNumbers(
    messagesOf(field(compared, 'commits', 'the comparison'), 'a compared commit'),
  );

  const entries: Entry[] = [];
  for (const number of numbers) {
    const pull = await gh(`repos/${repository}/pulls/${number}`);
    const labels = list(field(pull, 'labels', 'a pull request'), 'the labels of a pull request');
    if (labels.some((label) => text(label, 'name', 'a label') === IS_THE_RELEASE_ITSELF)) {
      continue;
    }
    const files = list(
      await gh(`repos/${repository}/pulls/${number}/files?per_page=100`),
      'the files of a pull request',
    );
    entries.push({
      number,
      title: text(pull, 'title', 'a pull request'),
      author: text(field(pull, 'user', 'a pull request'), 'login', 'the author of a pull request'),
      ships: shipsToUsers(files.map((file) => text(file, 'filename', 'a changed file'))),
    });
  }

  process.stdout.write(renderNotes(entries, repository, from, tag));
}

if (import.meta.main) {
  await main();
}
