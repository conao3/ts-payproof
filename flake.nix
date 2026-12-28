{
  description = "payproof: an auditable invoice agent";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-parts.url = "github:hercules-ci/flake-parts";
    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };
  outputs =
    inputs:
    inputs.flake-parts.lib.mkFlake { inherit inputs; } {
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      imports = [ inputs.treefmt-nix.flakeModule ];
      perSystem =
        { pkgs, ... }:
        let
          node = pkgs.nodejs_26;
          pnpm = pkgs.pnpm;
          appSrc = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.difference ./. (
              pkgs.lib.fileset.unions [
                (pkgs.lib.fileset.maybeMissing ./docs)
                (pkgs.lib.fileset.maybeMissing ./images)
                (pkgs.lib.fileset.maybeMissing ./.claude-dev)
                (pkgs.lib.fileset.maybeMissing ./proofs)
                (pkgs.lib.fileset.maybeMissing ./.github)
              ]
            );
          };
          oracle = pkgs.stdenv.mkDerivation {
            pname = "payproof-oracle";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./proofs;
              fileset = pkgs.lib.fileset.difference ./proofs (
                pkgs.lib.fileset.unions [
                  (pkgs.lib.fileset.maybeMissing ./proofs/.lake)
                  ./proofs/vectors.txt
                ]
              );
            };
            nativeBuildInputs = [ pkgs.lean4 ];
            buildPhase = ''
              runHook preBuild
              lake build --wfail
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              install -Dm755 .lake/build/bin/oracle $out/bin/payproof-oracle
              runHook postInstall
            '';
            meta.mainProgram = "payproof-oracle";
          };
          vp = pkgs.writeShellScriptBin "vp" ''
            root="$PWD"
            while [ ! -f "$root/pnpm-workspace.yaml" ]; do
              if [ "$root" = / ]; then exit 1; fi
              root="$(dirname "$root")"
            done
            if [ "$1" = install ]; then
              shift
              exec ${pnpm}/bin/pnpm install "$@"
            fi
            exec ${node}/bin/node "$root/node_modules/vite-plus/bin/vp" "$@"
          '';
        in
        {
          treefmt = {
            projectRootFile = "flake.nix";
            programs.nixfmt.enable = true;
          };
          devShells.default = pkgs.mkShell {
            packages = [
              node
              pnpm
              vp
              pkgs.gh
              pkgs.git
            ];
          };
          devShells.proofs = pkgs.mkShell {
            packages = [
              node
              pnpm
              vp
              oracle
              pkgs.lean4
            ];
          };
          checks.proofs = pkgs.runCommand "payproof-proofs" { } ''
            ${pkgs.lib.getExe oracle} vectors | diff -u ${./proofs/vectors.txt} -
            touch $out
          '';
          packages.oracle = oracle;
          packages.default = pkgs.stdenv.mkDerivation {
            pname = "payproof";
            version = "0.1.0";
            src = appSrc;
            nativeBuildInputs = [
              node
              pnpm
              pkgs.pnpmConfigHook
              pkgs.makeWrapper
            ];
            pnpmDeps = pkgs.fetchPnpmDeps {
              pname = "payproof";
              version = "0.1.0";
              src = appSrc;
              inherit pnpm;
              fetcherVersion = 5;
              hash = "sha256-vY+LZWBMf6YBjczx+Dzj9Rk0QpKn9HfNtfAxmPcKbsQ=";
            };
            buildPhase = ''
              runHook preBuild
              pnpm codegen
              node node_modules/vite-plus/bin/vp build
              node node_modules/vite-plus/bin/vp pack
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              CI=1 pnpm install --prod --frozen-lockfile --offline --ignore-scripts --config.trust-lockfile=true
              rm -rf node_modules/@payproof node_modules/.pnpm/node_modules/@payproof
              mkdir -p $out/lib/payproof/scripts $out/bin
              cp -r dist node_modules schema.graphql package.json $out/lib/payproof/
              cp scripts/start.ts $out/lib/payproof/scripts/
              makeWrapper ${node}/bin/node $out/bin/payproof \
                --set-default NODE_ENV production \
                --add-flags "$out/lib/payproof/scripts/start.ts"
              makeWrapper ${node}/bin/node $out/bin/payproof-seed \
                --add-flags "$out/lib/payproof/dist/api/seed.mjs"
              runHook postInstall
            '';
            meta.mainProgram = "payproof";
          };
        };
    };
}
