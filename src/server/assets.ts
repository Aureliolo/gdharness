import { existsSync } from 'node:fs';
import { protectedRefusal } from '../access.js';
import type { ToolResponse } from '../answer-json.js';
import { AssetError } from '../assets/download.js';
import { assetNamed, fetchAsset, searchAssets } from '../assets/library.js';
import { ASSET_KINDS } from '../assets/sources.js';
import { resolveWithinProject } from '../paths.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString, readNumber } from '../tool-args.js';
import { checkedProject } from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';

async function fetchInto(server: GodotServer, project: string, args: OperationParams): Promise<ToolResponse> {
  const asset = readNonEmptyString(args, 'asset') ?? '';
  const { id } = assetNamed(asset);
  const into = resolveWithinProject(project, readNonEmptyString(args, 'into') ?? `res://assets/${id}`);
  if (!into.ok) {
    return server.createErrorResponse(into.reason, PATH_SOLUTIONS);
  }
  const folder = `res://${into.relativePath}`;
  if (existsSync(into.absolutePath)) {
    return server.createErrorResponse(`${folder} already exists, and an asset goes only into a new folder.`, [
      'Pass into with a folder that does not exist yet',
    ]);
  }
  const kept = protectedRefusal(project, [folder]);
  if (kept !== null) {
    return server.createErrorResponse(kept);
  }
  const fetched = await fetchAsset(asset, readNonEmptyString(args, 'resolution') ?? '1k', into.absolutePath);
  return server.jsonTextResponse({
    asset,
    ...fetched,
    files: fetched.files.map((file) => `${folder}/${file}`),
    note: 'project_import reimport imports them.',
  });
}

export async function handleAssets(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  try {
    if (op === 'fetch_asset') {
      return await fetchInto(server, project.value.path, args);
    }
    const asked = readNonEmptyString(args, 'kind');
    return server.jsonTextResponse(
      await searchAssets(
        readNonEmptyString(args, 'query') ?? '',
        ASSET_KINDS.find((kind) => kind === asked),
        readNumber(args, 'maxResults') ?? 10,
      ),
    );
  } catch (error) {
    if (error instanceof AssetError) {
      return server.createErrorResponse(error.message, error.solutions);
    }
    throw error;
  }
}
