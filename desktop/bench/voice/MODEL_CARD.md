---
base_model: mlx-community/Qwen3-0.6B-4bit
library_name: mlx
license: apache-2.0
language:
  - en
tags:
  - lora
  - dictation
  - text-generation
---

# Eavesy Refine 0.6B · experimental MLX adapter

This research adapter edits short English transcripts, not audio. Pair it with
[the 4-bit MLX conversion](https://huggingface.co/mlx-community/Qwen3-0.6B-4bit)
of [Qwen3-0.6B](https://huggingface.co/Qwen/Qwen3-0.6B). Both model cards list
Apache-2.0. The adapter contains only the fine-tuned parameters.

## Training

Run train.py with the versions in requirements.txt. The generator creates 2,048
training and 48 validation pairs in English. No user captures or external
transcripts are included. The run uses 450 steps, batch size 4, seed 42,
learning rate 0.00005, eight layers and rank eight. The script masks prompt
tokens. Use the prompt in bench.py with thinking disabled.

## Evaluation and limitations

Raw exact matches reached 24/24 on development examples and 20/24 on separate
synthetic examples. Generation latency after warm-up was about 50 ms at
the median on the latter set. This excludes recognition, UI and paste.
These numbers describe a narrow test on a single Mac.

The model can invent text and remove constraints. For example, it changed
“No changes to mobile or tablet” into an unrelated sentence. It dropped the
first instruction in two multi-sentence requests. Do not use raw generations
for automatic insertion, tool execution or sending messages. Keep original
text visible and ask for review. The benchmark guard and local formatter
combined reached 23/24 with the desktop formatter in version 0.24.0.
Later local correction rules changed the fallback score. See README.md.

This candidate is for local evaluation. It is not included in Eavesy downloads.
