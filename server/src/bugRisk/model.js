/** Turns the ranks of one file into a number. Only its order among the files of one project means anything. */
export function scoreRow(model, row) {
  return model.weights.reduce((sum, weight, index) => sum + (weight * (row[index] - model.mean[index])) / model.scale[index], model.intercept);
}
