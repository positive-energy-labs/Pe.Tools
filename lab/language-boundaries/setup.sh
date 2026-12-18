#!/usr/bin/env bash
# Reproducible lab setup on Linux (no Revit, no Windows). Idempotent.
set -euo pipefail
LAB="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$LAB/../.." && pwd)"
REF="$ROOT/.artifacts/ref-54b75cdd1"
cd "$ROOT"
test -d ts/node_modules || mise run setup
# The reference commit carries Pe.Space.Runner + the Pe.Space it was hardened with (sibling branch, not an ancestor of HEAD).
[ -d "$REF" ] || git worktree add --detach "$REF" 54b75cdd185b65793c1f9634ec2854929d67a3f2
dotnet build "$REF/dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj" -c Release -nologo -v q
cd "$LAB/dotnet"
dotnet build Lab.Engine/Lab.Engine.csproj -c Release -nologo -v q
mkdir -p "$ROOT/.artifacts/lab-data"
dotnet "$ROOT/.artifacts/lab-bin/Lab.Engine/Release/net10.0/Lab.Engine.dll" --plenum "$ROOT/.artifacts/lab-data/plenum-sa7.bin"
# Feasibility flavours of the same engine.
dotnet publish Lab.Engine/Lab.Engine.csproj -c Release -r linux-x64 --self-contained false -p:PublishReadyToRun=true -o "$ROOT/.artifacts/lab-r2r" -nologo -v q
dotnet publish Lab.Engine/Lab.Engine.csproj -c Release -r linux-x64 -p:PublishAot=true -p:CppCompilerAndLinker=gcc -p:TrimMode=partial \
  -p:IlcGenerateCompleteTypeMetadata=true -o "$ROOT/.artifacts/lab-aot-partial" -nologo -v q 2>&1 | grep -vE "warning (IL|NETSDK)" || true
(cd Lab.Wasm && dotnet publish -c Release -p:PublishTrimmed=false -nologo -v q)
# The publishes above share obj/ with the JIT build; rebuild so the JIT binary is the current Rules.cs.
dotnet build Lab.Engine/Lab.Engine.csproj -c Release -nologo -v q
