#!/bin/zsh
set -eu
cd "${0:A:h}"
if [[ -x .local/session-rust/cargo/bin/cargo && -z "${RUSTUP_HOME:-}" ]]; then
  export CARGO_HOME="$PWD/.local/session-rust/cargo" RUSTUP_HOME="$PWD/.local/session-rust/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
export MACOSX_DEPLOYMENT_TARGET=14.0
cd desktop/rust
case "${1:-}" in
  --smoke)
    cargo build --locked --release --features dev,smoke
    log="$("${CARGO_TARGET_DIR:-target}/release/session-personal")"
    print -r -- "$log"
    [[ "$log" == *"SESSION_SMOKE OK"* ]]
    ;;
  --test) exec cargo test --locked --release -- --test-threads=1 ;;
  --test-camoufox) exec cargo test --locked --release offline_camoufox -- --ignored --test-threads=1 ;;
  --camoufox) exec cargo run --locked --release --features dev -- --camoufox ;;
  "") exec cargo run --locked --release --features dev ;;
  *) print -u2 "用法：启动预览.command [--camoufox | --smoke | --test | --test-camoufox]"; exit 2 ;;
esac
