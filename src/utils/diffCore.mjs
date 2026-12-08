/**
 * Pure LCS line-diff core supporting optional whitespace-insensitive comparison.
 */

export function normalizeLineForDiff(line, ignoreWhitespace = false) {
  if (!ignoreWhitespace) return line;
  return line.trim().replace(/\s+/g, ' ');
}

export function computeLineDiff(a, b, { ignoreWhitespace = false, maxCells = 4_000_000 } = {}) {
  const m = a.length;
  const n = b.length;
  const normA = ignoreWhitespace ? a.map(line => normalizeLineForDiff(line, true)) : a;
  const normB = ignoreWhitespace ? b.map(line => normalizeLineForDiff(line, true)) : b;

  let start = 0;
  while (start < m && start < n && normA[start] === normB[start]) {
    start++;
  }

  let endA = m;
  let endB = n;
  while (endA > start && endB > start && normA[endA - 1] === normB[endB - 1]) {
    endA--;
    endB--;
  }

  const ops = [];
  for (let p = 0; p < start; p++) {
    ops.push({ type: 'equal', left: p, right: p, text: a[p] });
  }

  const midM = endA - start;
  const midN = endB - start;

  if (midM > 0 && midN > 0) {
    if (midM * midN > maxCells) {
      for (let i = start; i < endA; i++) {
        ops.push({ type: 'remove', left: i, text: a[i] });
      }
      for (let j = start; j < endB; j++) {
        ops.push({ type: 'add', right: j, text: b[j] });
      }
    } else {
      const dp = Array.from({ length: midM + 1 }, () => new Uint32Array(midN + 1));
      for (let i = midM - 1; i >= 0; i--) {
        const ai = normA[start + i];
        const row = dp[i];
        const nextRow = dp[i + 1];
        for (let j = midN - 1; j >= 0; j--) {
          if (ai === normB[start + j]) row[j] = nextRow[j + 1] + 1;
          else row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
        }
      }

      let i = 0;
      let j = 0;
      while (i < midM && j < midN) {
        if (normA[start + i] === normB[start + j]) {
          ops.push({ type: 'equal', left: start + i, right: start + j, text: a[start + i] });
          i++;
          j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          ops.push({ type: 'remove', left: start + i, text: a[start + i] });
          i++;
        } else {
          ops.push({ type: 'add', right: start + j, text: b[start + j] });
          j++;
        }
      }
      while (i < midM) {
        ops.push({ type: 'remove', left: start + i, text: a[start + i] });
        i++;
      }
      while (j < midN) {
        ops.push({ type: 'add', right: start + j, text: b[start + j] });
        j++;
      }
    }
  } else {
    for (let i = start; i < endA; i++) {
      ops.push({ type: 'remove', left: i, text: a[i] });
    }
    for (let j = start; j < endB; j++) {
      ops.push({ type: 'add', right: j, text: b[j] });
    }
  }

  for (let offset = 0; offset < m - endA; offset++) {
    ops.push({ type: 'equal', left: endA + offset, right: endB + offset, text: a[endA + offset] });
  }

  return ops;
}
