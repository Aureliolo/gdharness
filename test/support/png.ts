import { decodePng, encodePng } from '../../src/png.js';

export interface Picture {
  readonly width: number;
  readonly height: number;
  pixel(x: number, y: number): [number, number, number, number];
}

export function readPng(png: Buffer): Picture {
  const { width, height, rgba } = decodePng(png);
  return {
    width,
    height,
    pixel: (x, y) => {
      const at = (y * width + x) * 4;
      return [rgba[at] ?? 0, rgba[at + 1] ?? 0, rgba[at + 2] ?? 0, rgba[at + 3] ?? 0];
    },
  };
}

export function solidPng(red: number, green: number, blue: number): Buffer {
  return pixelPng(4, 4, () => [red, green, blue, 255]);
}

export function pixelPng(
  width: number,
  height: number,
  colour: (x: number, y: number) => [number, number, number, number],
): Buffer {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      rgba.set(colour(x, y), (y * width + x) * 4);
    }
  }
  return encodePng({ width, height, rgba });
}
