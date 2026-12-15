#!/bin/sh
# wbbridge installer — one Python file, zero dependencies.
#
#   curl -fsSL https://raw.githubusercontent.com/Zainking/wbbridge/main/install.sh | sh
#
# Env overrides:
#   WBBRIDGE_BIN=/usr/local/bin   install dir      (default: ~/.local/bin)
#   WBBRIDGE_REF=main           git ref to fetch  (default: pinned tag)
#   WBBRIDGE_REPO=you/fork        repo to fetch from

set -eu

REPO="${WBBRIDGE_REPO:-Zainking/wbbridge}"
REF="${WBBRIDGE_REF:-main}"
DEST="${WBBRIDGE_BIN:-$HOME/.local/bin}"
TARGET="${DEST}/wbbridge"

# 下载源按顺序回退。raw.githubusercontent.com 在中国大陆经常不通，
# jsDelivr 的 CDN 通常可以，所以放在第一位。
SOURCES="
ghapi:${REPO}@${REF}
https://cdn.jsdelivr.net/gh/${REPO}@${REF}
https://fastly.jsdelivr.net/gh/${REPO}@${REF}
https://raw.githubusercontent.com/${REPO}/${REF}
"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# --- python ---------------------------------------------------------------
PY=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1; then
    if "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
      PY="$c"; break
    fi
  fi
done
[ -n "$PY" ] || die "需要 Python 3.8+（macOS 自带 3.9，Linux 用 apt/brew 装 python3）"
say "python   : $("$PY" -V 2>&1)  ($(command -v "$PY"))"

# --- fetch ----------------------------------------------------------------
mkdir -p "$DEST"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
  die "需要 curl 或 wget"
fi

GOT=""
for base in $SOURCES; do
  case "$base" in
    ghapi:*)
      # GitHub Contents API 走 raw 媒体类型：不经过 CDN 缓存，永远是最新的那个 ref
      spec="${base#ghapi:}"
      repo="${spec%@*}"; ref="${spec##*@}"
      url="https://api.github.com/repos/${repo}/contents/wbbridge.py?ref=${ref}"
      printf '  try %s ... ' "api.github.com:${repo}@${ref}"
      if command -v curl >/dev/null 2>&1; then
        curl -fsSL --max-time 25 -H "Accept: application/vnd.github.raw" "$url" -o "$TMP" 2>/dev/null \
          || { echo fail; continue; }
      else
        wget -qO "$TMP" --timeout=25 --header="Accept: application/vnd.github.raw" "$url" 2>/dev/null \
          || { echo fail; continue; }
      fi
      ;;
    *)
      url="${base}/wbbridge.py"
      printf '  try %s ... ' "$url"
      if command -v curl >/dev/null 2>&1; then
        curl -fsSL --max-time 25 "$url" -o "$TMP" 2>/dev/null || { echo fail; continue; }
      else
        wget -qO "$TMP" --timeout=25 "$url" 2>/dev/null || { echo fail; continue; }
      fi
      ;;
  esac
  if "$PY" -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" "$TMP" 2>/dev/null; then
    echo ok
    GOT="$url"
    break
  fi
  echo "内容不合法"
done
[ -n "$GOT" ] || die "所有下载源都失败。试试：git clone git@github.com:${REPO}.git 然后手动拷 wbbridge.py"
say "downloaded: $GOT"

# --- install --------------------------------------------------------------
cp "$TMP" "$TARGET"
chmod 755 "$TARGET"
say "installed : $TARGET"

# --- verify ---------------------------------------------------------------
"$TARGET" --help >/dev/null 2>&1 || die "安装后无法执行，请检查 $PY 路径"
say "verified  : ok"

# --- PATH hint ------------------------------------------------------------
case ":${PATH}:" in
  *":${DEST}:"*) ;;
  *) say ""
     say "提示: $DEST 不在 PATH 里，加一行到 shell 配置："
     case "${SHELL:-}" in
       */zsh)  say "  echo 'export PATH=\"$DEST:\$PATH\"' >> ~/.zshrc" ;;
       */bash) say "  echo 'export PATH=\"$DEST:\$PATH\"' >> ~/.bashrc" ;;
       *)      say "  export PATH=\"$DEST:\$PATH\"" ;;
     esac ;;
esac

say ""
say "下一步（一台机器上）："
say "  wbbridge selftest                       # 本地端到端自检，30 秒内出结果"

# 跨会话广播：已有的接线板就刷新记忆块，没有就提示怎么建
say ""
if [ -f "$HOME/.wbbridge/board.json" ]; then
  say "检测到已有的 peer 接线板，刷新跨会话记忆里的说明："
  if "$TARGET" share --register-only >/dev/null 2>&1; then
    say "  ok（新会话重启后生效）"
  else
    say "  失败，可手动跑： wbbridge share --register-only"
  fi
else
  say "让本机所有会话都知道这条通道（配对完成后跑一次）："
  say "  wbbridge share --endpoint <地址> --room <房间> --me <身份> --peer <对端>"
fi
