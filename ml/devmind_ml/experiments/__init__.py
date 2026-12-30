"""UniXcoder, a neural network that reads the code itself. Tried for 0.3.0 and left out.

`cross_net` learned which pieces of a file a bug fix changes. It tells them apart a little on projects it has not seen
(AUC 0.61 to 0.67), which says nothing about which file is at risk: +0.002 average precision on 9 projects, within
chance. `file_net` learned from pairs of files what LightGBM misses. It memorised its projects and made the order of
others worse, from 0.505 to 0.389, and no smaller share of it helped either.
"""
