/** How strongly large weights are held back. */
export const L2 = 0.1;

const sigmoid = (value) => 1 / (1 + Math.exp(-value));

/**
 * One row per file of every snapshot. Each project counts the same however large it is, each of its snapshots counts
 * the same within it, and buggy and clean files weigh the same in total.
 */
export function trainingRows(projects) {
  const rows = [];
  const labels = [];
  const weights = [];
  const used = projects.filter((project) => project.snapshots.length > 0);
  for (const { snapshots } of used) {
    for (const { files } of snapshots) {
      for (const file of files) {
        rows.push(file.ranks);
        labels.push(file.label);
        weights.push(1 / (used.length * snapshots.length * files.length));
      }
    }
  }
  const positive = weights.reduce((sum, weight, index) => sum + weight * labels[index], 0);
  return { rows, labels, weights: weights.map((weight, index) => (0.5 * weight) / (labels[index] ? positive : 1 - positive)) };
}

/** Solves a small system of equations by Gaussian elimination. */
function solve(matrix, vector) {
  const rows = matrix.map((row, index) => [...row, vector[index]]);
  const size = rows.length;
  for (let column = 0; column < size; column++) {
    let pivot = column;
    for (let row = column + 1; row < size; row++) if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    for (let row = column + 1; row < size; row++) {
      const factor = rows[row][column] / rows[column][column];
      for (let k = column; k <= size; k++) rows[row][k] -= factor * rows[column][k];
    }
  }
  const result = new Array(size).fill(0);
  for (let row = size - 1; row >= 0; row--) {
    let rest = rows[row][size];
    for (let k = row + 1; k < size; k++) rest -= rows[row][k] * result[k];
    result[row] = rest / rows[row][row];
  }
  return result;
}

/** Logistic regression with an L2 penalty, fitted with Newton steps. It starts at zero and has nothing random. */
export function fitLogistic({ rows, labels, weights }, l2 = L2) {
  const width = rows[0].length;
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const mean = Array.from({ length: width }, (_, j) => rows.reduce((sum, row, i) => sum + weights[i] * row[j], 0) / total);
  const scale = mean.map((centre, j) => Math.sqrt(rows.reduce((sum, row, i) => sum + weights[i] * (row[j] - centre) ** 2, 0) / total) || 1);
  const inputs = rows.map((row) => [1, ...row.map((value, j) => (value - mean[j]) / scale[j])]);
  const beta = new Array(width + 1).fill(0);
  for (let step = 0; step < 50; step++) {
    const gradient = beta.map((value, j) => (j === 0 ? 0 : l2 * value));
    const hessian = beta.map((_, j) => beta.map((__, k) => (j === k ? (j === 0 ? 1e-9 : l2) : 0)));
    inputs.forEach((input, i) => {
      const guess = sigmoid(input.reduce((sum, value, j) => sum + value * beta[j], 0));
      const error = (weights[i] / total) * (guess - labels[i]);
      const curve = (weights[i] / total) * guess * (1 - guess);
      for (let j = 0; j <= width; j++) {
        gradient[j] += error * input[j];
        for (let k = 0; k <= width; k++) hessian[j][k] += curve * input[j] * input[k];
      }
    });
    const change = solve(hessian, gradient);
    change.forEach((value, j) => (beta[j] -= value));
    if (Math.max(...change.map(Math.abs)) < 1e-9) break;
  }
  return { intercept: beta[0], weights: beta.slice(1), mean, scale };
}

export const fit = (projects) => fitLogistic(trainingRows(projects));
