#!/usr/bin/env bun

import process from 'node:process';
import { changedSince } from './docs/history.js';
import { INDEXNOW_KEY, PAGES, SITE_URL, urlOf } from './docs/pages.js';

async function ping(): Promise<void> {
  const before = process.env['BEFORE'] ?? '';
  const urlList = PAGES.filter((page) => changedSince(before, page)).map(urlOf);
  if (urlList.length === 0) {
    console.log('no page changed');
    return;
  }
  const answer = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      host: new URL(SITE_URL).host,
      key: INDEXNOW_KEY,
      keyLocation: `${SITE_URL}/${INDEXNOW_KEY}.txt`,
      urlList,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!answer.ok) {
    throw new Error(`IndexNow answered ${answer.status}`);
  }
  console.log(`IndexNow answered ${answer.status} for ${urlList.join(' ')}`);
}

try {
  await ping();
} catch (error) {
  console.log(`::warning::no ping sent: ${error instanceof Error ? error.message : String(error)}`);
}
