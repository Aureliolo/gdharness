export function fileNoCaseCompare(a: string, b: string): number {
  return ordered(pointsOf(a), pointsOf(b));
}

export function sortedByFileName<T>(items: readonly T[], nameOf: (item: T) => string): T[] {
  return items
    .map((item) => ({ item, points: pointsOf(nameOf(item)) }))
    .toSorted((a, b) => ordered(a.points, b.points))
    .map(({ item }) => item);
}

function ordered(a: readonly number[], b: readonly number[]): number {
  const names = new Names(a, b);
  return names.underscores() ?? names.dots() ?? names.rest();
}

function pointsOf(name: string): number[] {
  return Array.from(name, (character) => character.codePointAt(0) ?? END);
}

const END = 0;
const DOT = 0x2e;
const UNDERSCORE = 0x5f;
const ZERO = 0x30;
const NINE = 0x39;

function isDigit(point: number): boolean {
  return point >= ZERO && point <= NINE;
}

function upper(point: number): number {
  if (point < 0x80) {
    return point >= 0x61 && point <= 0x7a ? point - 0x20 : point;
  }
  const capital = Array.from(String.fromCodePoint(point).toUpperCase());
  return capital.length === 1 ? (capital[0]?.codePointAt(0) ?? point) : point;
}

class Names {
  private readonly left: readonly number[];
  private readonly right: readonly number[];
  private i = 0;
  private j = 0;

  constructor(left: readonly number[], right: readonly number[]) {
    this.left = left;
    this.right = right;
  }

  private get l(): number {
    return this.left[this.i] ?? END;
  }

  private get r(): number {
    return this.right[this.j] ?? END;
  }

  underscores(): number | null {
    while ((this.l === UNDERSCORE && this.r !== END) || (this.l !== END && this.r === UNDERSCORE)) {
      if (this.l !== UNDERSCORE) {
        return this.l === DOT ? -1 : 1;
      }
      if (this.r !== UNDERSCORE) {
        return this.r === DOT ? 1 : -1;
      }
      this.i += 1;
      this.j += 1;
    }
    return null;
  }

  dots(): number | null {
    while (this.l === DOT || this.r === DOT) {
      const leftDot = this.l === DOT;
      this.i += 1;
      if (!leftDot) {
        return 1;
      }
      const rightDot = this.r === DOT;
      this.j += 1;
      if (!rightDot) {
        return -1;
      }
      if (this.right[this.j] === undefined) {
        return 1;
      }
      if (this.left[this.i] === undefined) {
        return -1;
      }
    }
    return null;
  }

  rest(): number {
    while (this.l !== END) {
      if (this.r === END) {
        return 1;
      }
      const order = isDigit(this.l) || isDigit(this.r) ? this.numbers() : this.letters();
      if (order !== 0) {
        return order;
      }
    }
    return this.r === END ? 0 : -1;
  }

  private letters(): number {
    const order = Math.sign(upper(this.l) - upper(this.r));
    this.i += 1;
    this.j += 1;
    return order;
  }

  private numbers(): number {
    if (!isDigit(this.l)) {
      return 1;
    }
    if (!isDigit(this.r)) {
      return -1;
    }
    let leftEnd = this.i;
    while (isDigit(this.left[leftEnd] ?? END)) {
      leftEnd += 1;
    }
    let rightEnd = this.j;
    while (isDigit(this.right[rightEnd] ?? END)) {
      rightEnd += 1;
    }
    let i = this.i;
    while (this.left[i] === ZERO) {
      i += 1;
    }
    let j = this.j;
    while (this.right[j] === ZERO) {
      j += 1;
    }
    this.i = leftEnd;
    this.j = rightEnd;
    return Math.sign(leftEnd - i - (rightEnd - j)) || digitByDigit(this.left, i, leftEnd, this.right, j);
  }
}

function digitByDigit(
  left: readonly number[],
  i: number,
  leftEnd: number,
  right: readonly number[],
  j: number,
): number {
  for (let k = 0; i + k < leftEnd; k += 1) {
    const order = Math.sign((left[i + k] ?? END) - (right[j + k] ?? END));
    if (order !== 0) {
      return order;
    }
  }
  return 0;
}
