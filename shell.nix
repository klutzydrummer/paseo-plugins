# Pinned Node toolchain for the plugins in this repo, for home, host realise and the
# offline sandbox guest (no network, no Nix daemon, read-only /nix/store).
#   nix-shell --run 'plugin-deps context-compact && cd context-compact && npx tsc --noEmit && npm test'
# nixpkgs rev = the one in the host's /etc/nixos/flake.lock (already in the host store).
# sha256 = flake.lock narHash converted to nix32 (`nix hash convert --to nix32`).
let
  pkgs = import (builtins.fetchTarball {
    url = "https://github.com/nixos/nixpkgs/archive/6fcc160353f63555b560f25588925133c8f61f2a.tar.gz";
    sha256 = "0rmvi7fa3brb2zvj8y3dzl819q33xjrw0j95wwxqhb099kwhp3y4";
  }) { };
  lib = pkgs.lib;

  # Node 24 runs `node --test test/*.test.ts` with type stripping on by default.
  nodejs = pkgs.nodejs_24;

  # Every plugin with a package-lock.json. node_modules are built from the lockfile alone
  # (importNpmLock: one fetchurl per locked tarball, no hash file to keep in step).
  plugins = lib.filter (d: builtins.pathExists (./. + "/${d}/package-lock.json"))
    (lib.attrNames (lib.filterAttrs (_: t: t == "directory") (builtins.readDir ./.)));
  nodeModules = lib.genAttrs plugins (d: pkgs.importNpmLock.buildNodeModules {
    inherit nodejs;
    # The lockfiles leave out peer deps (e.g. @getpaseo/client), as --legacy-peer-deps writes them;
    # without the flag npm asks the registry for those and the sandboxed build fails.
    derivationArgs = {
      npmFlags = [ "--legacy-peer-deps" ];
      # The rewritten lockfiles (and npm's hidden one) name every fetched tarball by store path,
      # which kept all tarballs in the closure next to the unpacked tree. node_modules runs without them.
      postInstall = ''
        rm -f "$out/package.json" "$out/package-lock.json" "$out/node_modules/.package-lock.json"
      '';
    };
    npmRoot = builtins.path { path = ./. + "/${d}"; name = "${d}-npm-root";
      filter = p: _: lib.elem (baseNameOf p) [ "package.json" "package-lock.json" ]; };
  });

  # plugin-deps <plugin-dir>...: point each plugin's node_modules at its prebuilt copy in
  # the store (a symlink; no network, no npm). Refuses when package.json or the lockfile
  # differ from the ones the store copy was built from.
  pluginDeps = pkgs.writeShellApplication {
    name = "plugin-deps";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      declare -A built=(
        ${lib.concatMapStrings (d: ''["${d}"]="${nodeModules.${d}}"
        '') plugins}
      )
      # sha256 of package.json + package-lock.json as they were when the toolchain was built
      # (the store copies are rewritten by importNpmLock, so they cannot be compared directly).
      declare -A sums=(
        ${lib.concatMapStrings (d: ''["${d}"]="${builtins.hashFile "sha256" (./. + "/${d}/package.json")} ${builtins.hashFile "sha256" (./. + "/${d}/package-lock.json")}"
        '') plugins}
      )
      [ $# -gt 0 ] || { echo "usage: plugin-deps <plugin-dir>... (known: ${toString plugins})" >&2; exit 2; }
      for arg in "$@"; do
        dir=$(realpath -- "$arg")
        name=$(basename -- "$dir")
        store="''${built[$name]:-}"
        [ -n "$store" ] || { echo "plugin-deps: no prebuilt node_modules for $name" >&2; exit 1; }
        have="$(sha256sum < "$dir/package.json" | cut -d' ' -f1) $(sha256sum < "$dir/package-lock.json" | cut -d' ' -f1)"
        [ "$have" = "''${sums[$name]}" ] || { echo "plugin-deps: $name/package.json or package-lock.json differs from the toolchain build; re-realise the toolchain" >&2; exit 1; }
        if [ -e "$dir/node_modules" ] && [ ! -L "$dir/node_modules" ]; then
          echo "plugin-deps: $name/node_modules exists and is not a link; remove it first" >&2; exit 1
        fi
        ln -sfn "$store/node_modules" "$dir/node_modules"
        echo "plugin-deps: $name/node_modules -> $store/node_modules"
      done
    '';
  };
in
pkgs.mkShellNoCC {
  packages = [ nodejs pluginDeps ];
  # tools/bundle-check.mjs reads this; the host keeps the link pointed at its current paseo.
  shellHook = ''
    export PASEO_COMPILER_BUILD="''${PASEO_COMPILER_BUILD:-/home/brandon/.cache/orch/toolchains/paseo/lib/paseo/packages/server/dist/server/server/plugins/compiler-build.js}"
  '';
  passthru = { inherit nodeModules; };
}
