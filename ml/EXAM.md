# Rules of the final test, version 0.3.0

Written on 2026-12-30, before the first model was trained.

- **Projects:** the 18 in `UNSEEN` (`devmind_ml/projects.py`). They were chosen for language and size, not by result. No
  version has learned from them and nobody looks at their numbers before the model is frozen. A project without a valid
  snapshot (at least 20 source files, enough later fixes) drops out by the rules that already hold for 0.1.1.
- **Development:** only the 40 known projects, of which 35 have a valid snapshot, always judged on projects the model did not learn from.
- **Question:** which source files will a bug fix touch in the 180 days after the snapshot.
- **Main measure:** average precision, averaged over the snapshots of a project and then over the projects.
- **Opponent:** the present model 0.1.1 on the same snapshots. Also shown: files ordered by size times changes.
- **0.3.0 replaces 0.1.1 only if** its mean average precision is higher and the middle 95% of the difference, from
  resampling the projects 10,000 times, lies above zero.
- **The neural network stays in only if** it helps on the known projects by the same rule. Otherwise the smaller model
  without it is the candidate.
- **Once.** The test runs one time. All numbers are reported, whatever they are.

## Frozen on 2026-12-30, before the test

- The neural network did not help on the known projects (see `devmind_ml/experiments/__init__.py`), so by the rule above
  the candidate is LightGBM alone: 0.534 against 0.522 on the 35 known projects, each judged by models that had not
  learned from it (middle 95% of the difference: 0.005 to 0.019).
- SHA-256 of `model/model.json`, which holds the checksums of the rankers: `12005e35f4ac3bb5df663f07c7a7ff2e09fe55f74e912220982fc41347a9d7ab`
- SHA-256 of `devmind_ml/features.py`: `8be731caa3251846416736e30a32b749ac4abf1d0966565d5a944ab0491e20f3`

## Result, 2026-12-30

**Not passed.** 0.452 against 0.446, better in 12 of 18 projects, middle 95% of the difference from -0.005 to +0.016.
0.3.0 does not replace 0.1.1. All numbers are in `model/exam.json`. These 18 projects have now been seen: a later version
needs new ones.
