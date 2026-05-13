#!/usr/bin/env bash
set -euo pipefail

FONT_ZIP=${1:-/tmp/MapleMono-NF-CN.zip}
WORK_DIR=${2:-/tmp/maple-font-src}
OUT_DIR=${3:-static/fonts}
TEXT_FILE="$WORK_DIR/project-font-chars.txt"
SOURCE_FILES=(server.py README.md static/index.html static/app.js static/styles.css)

mkdir -p "$WORK_DIR" "$OUT_DIR"
unzip -o -j "$FONT_ZIP" "MapleMono-NF-CN-Regular.ttf" "MapleMono-NF-CN-Bold.ttf" -d "$WORK_DIR"

python3 - "$TEXT_FILE" "${SOURCE_FILES[@]}" <<'PY'
from pathlib import Path
import sys

out = Path(sys.argv[1])
chars = set(chr(i) for i in range(32, 127))
chars.update("\n\t。，“”：；？！、（）【】《》￥·—…｜黑白胜负平局错误异常重试重新对局比赛规则模型排行榜得分胜率排名")

for name in sys.argv[2:]:
    path = Path(name)
    if path.exists():
        chars.update(path.read_text(encoding="utf-8", errors="ignore"))

out.write_text("".join(sorted(chars)), encoding="utf-8")
PY

pyftsubset "$WORK_DIR/MapleMono-NF-CN-Regular.ttf" \
  --output-file="$OUT_DIR/MapleMono-NF-CN-Regular.woff2" \
  --flavor=woff2 \
  --text-file="$TEXT_FILE" \
  --layout-features='*' \
  --glyph-names \
  --symbol-cmap \
  --legacy-cmap \
  --notdef-glyph \
  --notdef-outline \
  --recommended-glyphs

pyftsubset "$WORK_DIR/MapleMono-NF-CN-Bold.ttf" \
  --output-file="$OUT_DIR/MapleMono-NF-CN-Bold.woff2" \
  --flavor=woff2 \
  --text-file="$TEXT_FILE" \
  --layout-features='*' \
  --glyph-names \
  --symbol-cmap \
  --legacy-cmap \
  --notdef-glyph \
  --notdef-outline \
  --recommended-glyphs
