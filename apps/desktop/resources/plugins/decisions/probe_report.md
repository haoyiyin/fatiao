# Laya calibration probe report

Model: `mizchi/laya-multilingual-onnx` (mmBERT-base, fp16, ONNX opset 18).
Probe data: `mteb/amazon_massive_intent` (choice / scenario-noul) +
`tyqiangz/multilingual-sentiments` (sentiment noul / score).

## Instruction phrasing selection (noul: negative opinion)

| lang | variant | instruction | acc | ECE |
|---|---|---|---|---|
| en | 0 | Is the reviewer's opinion of the product negative? | 0.685 | 0.274 |
| en | 1 | Does the reviewer express a negative opinion about the product? | 0.725 | 0.250 |
| en | 2 | Is the review negative? | 0.685 | 0.266 |

→ **en** picks variant 1 (acc 0.725): `Does the reviewer express a negative opinion about the product?`
| zh | 0 | 评价者对商品的评价是负面的吗？ | 0.665 | 0.181 |
| zh | 1 | 评价者是否表达了对商品的负面看法？ | 0.515 | 0.343 |
| zh | 2 | 这条评价是差评吗？ | 0.645 | 0.209 |

→ **zh** picks variant 0 (acc 0.665): `评价者对商品的评价是负面的吗？`
| ja | 0 | レビュー投稿者は商品に対して否定的な意見を持っていますか？ | 0.465 | 0.375 |
| ja | 1 | 投稿者は商品について否定的な意見を述べていますか？ | 0.545 | 0.320 |
| ja | 2 | このレビューは否定的ですか？ | 0.530 | 0.333 |

→ **ja** picks variant 1 (acc 0.545): `投稿者は商品について否定的な意見を述べていますか？`
| es | 0 | ¿La opinión del autor sobre el producto es negativa? | 0.730 | 0.187 |
| es | 1 | ¿El autor expresa una opinión negativa sobre el producto? | 0.715 | 0.210 |
| es | 2 | ¿La reseña es negativa? | 0.715 | 0.190 |

→ **es** picks variant 0 (acc 0.730): `¿La opinión del autor sobre el producto es negativa?`
| ar | 0 | هل رأي المراجع في المنتج سلبي؟ | 0.545 | 0.387 |
| ar | 1 | هل يعبر المراجع عن رأي سلبي تجاه المنتج؟ | 0.590 | 0.335 |
| ar | 2 | هل المراجعة سلبية؟ | 0.575 | 0.332 |

→ **ar** picks variant 1 (acc 0.590): `هل يعبر المراجع عن رأي سلبي تجاه المنتج؟`

## Per-language probe accuracy (raw model, T=1)

| lang | choice | noul | score |
|---|---|---|---|
| en | 0.739 (n=180) | 0.470 (n=200) | 0.817 (n=60) |
| zh | 0.806 (n=180) | 0.410 (n=200) | 0.750 (n=60) |
| zh-hant | 0.706 (n=180) | - | 0.650 (n=60) |
| ja | 0.733 (n=180) | 0.515 (n=200) | 0.717 (n=60) |
| ko | 0.700 (n=180) | - | 0.600 (n=60) |
| es | 0.750 (n=180) | 0.460 (n=200) | 0.767 (n=60) |
| ru | 0.722 (n=180) | - | 0.800 (n=60) |
| vi | 0.578 (n=180) | - | 0.700 (n=60) |
| ar | 0.739 (n=180) | 0.455 (n=200) | 0.683 (n=60) |

## Temperature fit

| bucket | n | acc@T=1 | ECE@T=1 | T | acc | ECE |
|---|---|---|---|---|---|---|
| choice:2 | 540 | 0.844 | 0.070 | **1.691** | 0.844 | 0.025 |
| choice:3-5 | 540 | 0.711 | 0.164 | **2.124** | 0.711 | 0.035 |
| choice:6-10 | 540 | 0.602 | 0.239 | **2.287** | 0.602 | 0.055 |
| noul:2 | 1000 | 0.651 | 0.244 | **5.050** | 0.651 | 0.034 |
| score:3-5 | 1000 | 0.462 | 0.153 | **2.401** | 0.462 | 0.014 |

## Selective automation (calibrated probabilities)

Accuracy of the answers you would *act on* at a given probability gate.

| bucket | gate | coverage | accuracy when acting |
|---|---|---|---|
| choice:2 | 0.50 | 100% | 0.844 |
| choice:2 | 0.60 | 91% | 0.868 |
| choice:2 | 0.70 | 79% | 0.911 |
| choice:2 | 0.80 | 69% | 0.944 |
| choice:2 | 0.90 | 51% | 0.982 |
| choice:3-5 | 0.50 | 76% | 0.805 |
| choice:3-5 | 0.60 | 68% | 0.847 |
| choice:3-5 | 0.70 | 59% | 0.887 |
| choice:3-5 | 0.80 | 48% | 0.931 |
| choice:3-5 | 0.90 | 31% | 0.976 |
| choice:6-10 | 0.50 | 64% | 0.787 |
| choice:6-10 | 0.60 | 56% | 0.834 |
| choice:6-10 | 0.70 | 46% | 0.864 |
| choice:6-10 | 0.80 | 33% | 0.910 |
| choice:6-10 | 0.90 | 15% | 0.976 |
| noul:2 | 0.50 | 100% | 0.651 |
| noul:2 | 0.60 | 66% | 0.693 |
| noul:2 | 0.70 | 33% | 0.768 |
| noul:2 | 0.80 | 10% | 0.856 |
| noul:2 | 0.90 | 1% | 0.714 |
| score:3-5 | 0.50 | 28% | 0.547 |
| score:3-5 | 0.60 | 8% | 0.631 |
| score:3-5 | 0.70 | 2% | 0.722 |

