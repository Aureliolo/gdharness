export function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

export function gigabytes(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(2);
}
