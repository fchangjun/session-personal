#!/bin/zsh
set -eu
export SESSION_BUILD_CWD="$PWD"
cd -- "${0:A:h}"
if [[ -z "${RUSTUP_HOME:-}" && -x .local/session-rust/cargo/bin/cargo ]]; then
    export RUSTUP_HOME="$PWD/.local/session-rust/rustup"
    export CARGO_HOME="$PWD/.local/session-rust/cargo"
    export PATH="$CARGO_HOME/bin:$PATH"
fi
export MACOSX_DEPLOYMENT_TARGET=14.0
exec cargo run --quiet --locked --release --manifest-path scripts/package/Cargo.toml -- "$@"
