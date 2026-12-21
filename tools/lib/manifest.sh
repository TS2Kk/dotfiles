# 共享 MANIFEST.tsv 解析与字段校验函数（由 install.sh / check-sync.sh / mycfg-post / test 共用）

MANIFEST_SRC=""
MANIFEST_DST=""
MANIFEST_MODE=""
MANIFEST_DESC=""
MANIFEST_EXTRA=""
MANIFEST_FIELDS_COUNT=0
MANIFEST_ERR=""

# 解析单行 MANIFEST.tsv：
#   返回 2：空行或注释行（跳过）
#   返回 0：解析并校验通过，设置 MANIFEST_SRC/DST/MODE/DESC/EXTRA/FIELDS_COUNT
#   返回 1：字段格式或枚举非法，设置 MANIFEST_ERR
manifest_parse_line() {
  local line="$1"
  MANIFEST_SRC=""
  MANIFEST_DST=""
  MANIFEST_MODE=""
  MANIFEST_DESC=""
  MANIFEST_EXTRA=""
  MANIFEST_FIELDS_COUNT=0
  MANIFEST_ERR=""

  case "${line:-}" in
    ''|'#'*) return 2 ;;
  esac

  # 显式按制表符切分，避免 IFS=$'\t' 折叠空列导致第 5 列错位
  local _fields=()
  local _rest="$line"
  while [[ "$_rest" == *$'\t'* ]]; do
    _fields+=("${_rest%%$'\t'*}")
    _rest="${_rest#*$'\t'}"
  done
  _fields+=("$_rest")

  MANIFEST_FIELDS_COUNT=${#_fields[@]}
  if [[ "$MANIFEST_FIELDS_COUNT" -ne 4 && "$MANIFEST_FIELDS_COUNT" -ne 5 ]]; then
    MANIFEST_ERR="字段数必须为 4 或 5（实际 ${MANIFEST_FIELDS_COUNT}）：$line"
    return 1
  fi

  local f
  for f in "${_fields[@]}"; do
    if [[ "$f" == ' '* || "$f" == *' ' ]]; then
      MANIFEST_ERR="字段包含首尾空格：$line"
      return 1
    fi
  done

  MANIFEST_SRC="${_fields[0]}"
  MANIFEST_DST="${_fields[1]}"
  MANIFEST_MODE="${_fields[2]}"
  MANIFEST_DESC="${_fields[3]}"
  MANIFEST_EXTRA="${_fields[4]:-}"

  if [[ -z "$MANIFEST_SRC" ]]; then
    MANIFEST_ERR="src 不能为空：$line"
    return 1
  fi
  if [[ "$MANIFEST_DST" != '~/'* && "$MANIFEST_DST" != /* ]]; then
    MANIFEST_ERR="dst 必须为 ~/... 或绝对路径：$MANIFEST_DST"
    return 1
  fi
  if [[ "$MANIFEST_MODE" != user && "$MANIFEST_MODE" != root ]]; then
    MANIFEST_ERR="mode 必须为 user 或 root（实际 ${MANIFEST_MODE}）：$MANIFEST_SRC"
    return 1
  fi
  if [[ -n "$MANIFEST_EXTRA" && "$MANIFEST_EXTRA" != state && "$MANIFEST_EXTRA" != mirror ]]; then
    MANIFEST_ERR="extra 必须为空、state 或 mirror（实际 ${MANIFEST_EXTRA}）：$MANIFEST_SRC"
    return 1
  fi
  return 0
}

manifest_expand_dst() {
  local dst="$1"
  printf '%s' "${dst/#\~/$HOME}"
}
