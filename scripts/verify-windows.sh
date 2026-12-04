#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
runner=$(wslpath -w "$root/scripts/verify-windows.ps1")

if [[ ${1:-} == --sdk-feed && $# == 1 ]]; then
    pin=$(python -c 'import json,sys; print(json.load(open(sys.argv[1]))["msbuild-sdks"]["Pe.Revit.Sdk"])' "$root/global.json")
    feed="$HOME/source/feeds/pe-revit-sdk"
    mkdir -p -- "$feed"
    exec powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$runner" \
        -Mode sdk-feed -Revision "$pin" -Target "$(wslpath -w "$feed")"
fi

if (( $# < 1 || $# > 4 )); then
    echo "Usage: $0 <pushed-branch> [build|test-plan|test|catalog-check] [project-or-solution] [configuration-or-test-filter]" >&2
    exit 2
fi

branch=$1
mode=${2:-build}
if [[ ! $branch =~ ^[[:alnum:]][[:alnum:]./_-]*$ || $mode != @(build|test-plan|test|catalog-check) ]]; then
    echo "Expected a GitHub branch name and build, test-plan, test or catalog-check." >&2
    exit 2
fi
git check-ref-format "refs/heads/$branch"
revision=$(git -C "$root" rev-parse --verify 'HEAD^{commit}')
args=(-Mode "$mode" -Branch "$branch" -Revision "$revision")
if [[ $mode == catalog-check ]]; then
    if (( $# != 2 )); then
        echo "Usage: $0 <pushed-branch> catalog-check" >&2
        exit 2
    fi
    mkdir -p -- "$root/.artifacts"
    catalog=$(mktemp "$root/.artifacts/windows-catalog.XXXXXXXX")
    trap 'rm -f -- "$catalog"' EXIT
    cd "$root/ts/packages/host-contracts"
    node scripts/sdk-wire.ts --check
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$runner" \
        "${args[@]}" -Target "$(wslpath -w "$catalog")"
    node --import jiti/register scripts/host-typegen.ts --catalog "$catalog" --check
    node scripts/ops-catalog-hash.ts
    exit 0
fi
if (( $# >= 3 )); then
    args+=(-Target "$3")
fi
if (( $# == 4 )); then
    args+=(-Option "$4")
fi
exec powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$runner" "${args[@]}"
