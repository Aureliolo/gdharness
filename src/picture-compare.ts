import type { Bitmap } from './png.js';

export interface ChangedArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly pixels: number;
}

const TILE = 16;
const MARK: readonly number[] = [255, 0, 255, 255];
const MARK_THICKNESS = 2;
const MARK_MARGIN = 2;

interface Tile {
  left: number;
  top: number;
  right: number;
  bottom: number;
  pixels: number;
}

// Changed pixels in neighbouring tiles are one area, so a redrawn word is not a hundred of them.
export function changedAreas(saved: Bitmap, taken: Bitmap, tolerance: number): ChangedArea[] {
  const across = Math.ceil(taken.width / TILE);
  const tiles = new Map<number, Tile>();
  for (let y = 0; y < taken.height; y += 1) {
    for (let x = 0; x < taken.width; x += 1) {
      if (differs(saved.rgba, taken.rgba, (y * taken.width + x) * 4, tolerance)) {
        add(tiles, Math.floor(y / TILE) * across + Math.floor(x / TILE), x, y);
      }
    }
  }
  const areas: ChangedArea[] = [];
  for (const [first, tile] of tiles) {
    tiles.delete(first);
    areas.push(joined(tile, first, tiles, across));
  }
  return areas.toSorted((a, b) => b.pixels - a.pixels);
}

export function markedPicture(taken: Bitmap, areas: readonly ChangedArea[]): Bitmap {
  const marked: Bitmap = { width: taken.width, height: taken.height, rgba: Buffer.from(taken.rgba) };
  const out = MARK_MARGIN + MARK_THICKNESS;
  for (const area of areas) {
    const left = area.x - out;
    const top = area.y - out;
    const width = area.width + out * 2;
    const height = area.height + out * 2;
    fill(marked, left, top, width, MARK_THICKNESS);
    fill(marked, left, top + height - MARK_THICKNESS, width, MARK_THICKNESS);
    fill(marked, left, top, MARK_THICKNESS, height);
    fill(marked, left + width - MARK_THICKNESS, top, MARK_THICKNESS, height);
  }
  return marked;
}

function differs(saved: Buffer, taken: Buffer, at: number, tolerance: number): boolean {
  for (let channel = at; channel < at + 4; channel += 1) {
    if (Math.abs((saved[channel] ?? 0) - (taken[channel] ?? 0)) > tolerance) {
      return true;
    }
  }
  return false;
}

function add(tiles: Map<number, Tile>, key: number, x: number, y: number): void {
  const tile = tiles.get(key);
  if (tile === undefined) {
    tiles.set(key, { left: x, top: y, right: x, bottom: y, pixels: 1 });
    return;
  }
  tile.left = Math.min(tile.left, x);
  tile.right = Math.max(tile.right, x);
  tile.bottom = y;
  tile.pixels += 1;
}

function joined(start: Tile, key: number, tiles: Map<number, Tile>, across: number): ChangedArea {
  const whole = { ...start };
  const waiting = [key];
  for (let at = waiting.pop(); at !== undefined; at = waiting.pop()) {
    for (const next of neighbours(at, across)) {
      const tile = tiles.get(next);
      if (tile !== undefined) {
        tiles.delete(next);
        waiting.push(next);
        whole.left = Math.min(whole.left, tile.left);
        whole.top = Math.min(whole.top, tile.top);
        whole.right = Math.max(whole.right, tile.right);
        whole.bottom = Math.max(whole.bottom, tile.bottom);
        whole.pixels += tile.pixels;
      }
    }
  }
  return {
    x: whole.left,
    y: whole.top,
    width: whole.right - whole.left + 1,
    height: whole.bottom - whole.top + 1,
    pixels: whole.pixels,
  };
}

function neighbours(key: number, across: number): number[] {
  const column = key % across;
  const columns = [column - 1, column, column + 1].filter((x) => x >= 0 && x < across);
  return [-across, 0, across].flatMap((row) => columns.map((x) => key - column + x + row));
}

function fill(picture: Bitmap, left: number, top: number, width: number, height: number): void {
  for (let y = Math.max(0, top); y < Math.min(picture.height, top + height); y += 1) {
    for (let x = Math.max(0, left); x < Math.min(picture.width, left + width); x += 1) {
      picture.rgba.set(MARK, (y * picture.width + x) * 4);
    }
  }
}
