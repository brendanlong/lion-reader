# Production Dockerfile for Lion Reader
# Multi-stage build for optimal image size

# CDN base URL for the hashed /_next/static assets. Unset by default (bare
# `docker build` → origin-served); production supplies it via fly.toml. Declared
# globally and re-declared per stage so the Next build and the runtime always
# agree on the value. See next.config.ts for what it does.
ARG ASSET_PREFIX

# The instance's public URL and contact details. Global for the same reason:
# Next inlines them into the client and the pages it prerenders (sitemap,
# legal pages) at build time, while the esbuild-bundled worker, bot and server
# read them at runtime, so both stages must see one value (src/lib/contact.ts).
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_CONTACT_EMAIL
ARG NEXT_PUBLIC_FEEDBACK_FORM_URL
ARG NEXT_PUBLIC_DISCORD_SERVER_URL

# =============================================================================
# Stage 1: Base image with pnpm (for building)
# =============================================================================
# Every stage uses this exact tag. The Node version is spelled out so a Node
# security release reaches production as a Dependabot PR rather than whenever a
# builder happens to re-pull a floating tag, and identical tags let Dependabot
# bump them in one PR. Dependabot keeps the -alpineX.Y suffix, so moving Alpine
# stays a deliberate edit (see the rust-base stage for why that matters). Node
# only publishes images for recent Alpine releases: once it stops building this
# suffix, Dependabot goes quiet and Node updates stop until Alpine is bumped.
FROM node:26.15.1-alpine3.24 AS base

# Install the exact pnpm version package.json's packageManager names (Node 26
# no longer bundles corepack, so install it with npm).
RUN --mount=type=bind,source=package.json,target=/tmp/package.json \
    npm install -g "$(node -p 'require("/tmp/package.json").packageManager.split("+")[0]')"

# Scripts run on this image's Node, not a second copy from devEngines.runtime
# (pnpm would pick the glibc build, which can't start on this musl image). The
# deps stage is the only install: without VERIFY_DEPS_BEFORE_RUN=false, pnpm
# re-installs before each build script whenever a cached deps layer is older
# than the freshly copied manifests.
ENV PNPM_CONFIG_RUNTIME=false PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false

# Set working directory
WORKDIR /app

# =============================================================================
# Stage 2: Install dependencies
# =============================================================================
FROM base AS deps

# Copy package files
# pnpm-workspace.yaml holds our dependency overrides (security pins) and build
# settings, so pnpm must see it here for --frozen-lockfile to resolve correctly.
# native/* are workspace packages, so their manifests must be present too.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY native/sanitizer/package.json ./native/sanitizer/package.json
COPY native/readability/package.json ./native/readability/package.json
COPY native/feed-parser/package.json ./native/feed-parser/package.json
COPY native/markdown/package.json ./native/markdown/package.json
COPY native/speech-encoder/package.json ./native/speech-encoder/package.json

# Install all dependencies (including devDependencies for building)
# Use --ignore-scripts because postinstall needs files not yet copied
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts

# =============================================================================
# Stage 3a: The Rust toolchain production compiles with
# =============================================================================
# The Alpine version decides which rustc production compiles with, so it only
# moves when someone edits it; rust-toolchain.toml says why CI has to match.
FROM node:26.15.1-alpine3.24 AS rust-base

WORKDIR /app

RUN apk add --no-cache rust cargo

COPY rust-toolchain.toml ./
RUN pinned="$(sed -n 's/^channel *= *"\([^"]*\)".*/\1/p' rust-toolchain.toml)" && \
    actual="$(rustc --version | cut -d' ' -f2)" && \
    case "$actual" in \
      "$pinned" | "$pinned".*) ;; \
      *) echo "Alpine ships rustc $actual but rust-toolchain.toml pins $pinned." \
              "Set channel = \"${actual%.*}\" there (and re-run CI) or pin an" \
              "Alpine tag that ships $pinned." >&2; \
         exit 1 ;; \
    esac

# =============================================================================
# Stage 3b: Build the native (Rust) modules for this image's platform (musl)
# =============================================================================
# A separate stage keyed only on native/ sources: pure-TS deploys hit the layer
# cache and skip the Rust toolchain install and cargo build entirely, and when
# Rust does change, BuildKit runs this stage in parallel with the JS build.
# native/build.mjs is plain `node` + `cargo` — no pnpm/node_modules needed.
# Cache mounts keep crate downloads and incremental build artifacts across
# builds (build.mjs copies each artifact out of target/ to <crate>.node).
FROM rust-base AS native-builder

# speech-encoder compiles Fraunhofer FDK AAC, which is C++.
RUN apk add --no-cache g++

# .dockerignore excludes native/target/ and native/*/*.node so local build
# artifacts can't leak into (or bust the cache of) this layer.
COPY native ./native

RUN --mount=type=cache,id=cargo-registry,target=/root/.cargo/registry \
    --mount=type=cache,id=cargo-git,target=/root/.cargo/git \
    --mount=type=cache,id=cargo-target-native,target=/app/native/target \
    node native/build.mjs

# =============================================================================
# Stage 3c: The search service, its own image (fly.search.toml builds this
# target; the app's image never includes it)
# =============================================================================
FROM rust-base AS search-builder

COPY native ./native

# The target dir is a cache mount, so the binary is copied out in the same step.
RUN --mount=type=cache,id=cargo-registry,target=/root/.cargo/registry \
    --mount=type=cache,id=cargo-git,target=/root/.cargo/git \
    --mount=type=cache,id=cargo-target-search,target=/app/native/target \
    cargo build --release --locked --manifest-path native/Cargo.toml -p lion-reader-search && \
    cp native/target/release/lion-reader-search /usr/local/bin/lion-reader-search

# The Alpine release rust-base's Node image is built on, so the binary finds
# the musl and libgcc it was linked against. Dependabot ignores this tag: move
# it with the Node tags' -alpine suffix.
FROM alpine:3.24 AS search

RUN apk add --no-cache libgcc

COPY --from=search-builder /usr/local/bin/lion-reader-search /usr/local/bin/lion-reader-search

CMD ["/usr/local/bin/lion-reader-search"]

# =============================================================================
# Stage 4: Build the application
# =============================================================================
FROM base AS builder

WORKDIR /app

# Copy dependencies from deps stage
COPY --from=deps /app/node_modules ./node_modules

# Steps that depend ONLY on node_modules / the native-builder stage go ABOVE
# `COPY . .` so a source-only change (the common deploy) leaves them cached and
# jumps straight to `pnpm build`. public/phonon/ and native/*/*.node are in
# .dockerignore, so the `COPY . .` overlay below won't clobber what we generate.

# Copy the phonon-tts runtime to public/ (reads node_modules only). Copy just
# the script first so this layer busts only when the script itself changes.
COPY scripts/copy-phonon-runtime.mjs ./scripts/copy-phonon-runtime.mjs
RUN node scripts/copy-phonon-runtime.mjs

# Compiled native modules (the runner also copies these out of this stage)
COPY --from=native-builder /app/native/sanitizer/sanitizer.node ./native/sanitizer/sanitizer.node
COPY --from=native-builder /app/native/readability/readability.node ./native/readability/readability.node
COPY --from=native-builder /app/native/feed-parser/feed-parser.node ./native/feed-parser/feed-parser.node
COPY --from=native-builder /app/native/markdown/markdown.node ./native/markdown/markdown.node
COPY --from=native-builder /app/native/speech-encoder/speech-encoder.node ./native/speech-encoder/speech-encoder.node

# Copy source code
COPY . .

# Set environment for build
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# NOTE: GIT_COMMIT_SHA (surfaced in the outgoing User-Agent) is deliberately
# NOT consumed in this builder stage — it's stamped into the final runner layer
# instead (see the "Build provenance" block near the end of this file), so this
# expensive `pnpm build` stays cacheable across deploys even as the SHA changes.
# Dummy URLs for build - modules check these exist but don't connect
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
ENV REDIS_URL="redis://localhost:6379"

# CDN base URL for /_next/static (see the global ARG at the top of this file).
# Demo hero/OG images are imported into the Next build too, so they're hashed
# into /_next/static/media and served from this same CDN origin automatically.
ARG ASSET_PREFIX
ENV ASSET_PREFIX=$ASSET_PREFIX

# See the global ARGs at the top of this file.
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_CONTACT_EMAIL
ARG NEXT_PUBLIC_FEEDBACK_FORM_URL
ARG NEXT_PUBLIC_DISCORD_SERVER_URL
ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_CONTACT_EMAIL=$NEXT_PUBLIC_CONTACT_EMAIL \
    NEXT_PUBLIC_FEEDBACK_FORM_URL=$NEXT_PUBLIC_FEEDBACK_FORM_URL \
    NEXT_PUBLIC_DISCORD_SERVER_URL=$NEXT_PUBLIC_DISCORD_SERVER_URL
# Without it the build would inline "" and every link and OAuth redirect would
# point at localhost, so refuse to build rather than deploy that.
RUN test -n "$NEXT_PUBLIC_APP_URL" || \
    { echo "Set NEXT_PUBLIC_APP_URL as a build arg (fly.toml [build.args])" >&2; exit 1; }

# Client-side Sentry DSN. NEXT_PUBLIC_* vars are inlined into the client
# bundle at build time, so a runtime secret is not enough — the DSN must be
# provided to the build (fly.toml [build.args]). DSNs are not secret (they
# ship in the client bundle by design). Empty means client Sentry is disabled.
ARG NEXT_PUBLIC_SENTRY_DSN=""
ENV NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN

# GoatCounter count endpoint. Build-time for the same reason as the Sentry DSN.
# Setting it here (even to "") is what makes Next inline it into the nodejs/edge
# bundles too, which is load-bearing: the client beacon and the proxy's CSP then
# read one frozen literal and cannot disagree about whether analytics is on.
# A runtime -e on this var therefore does nothing. See src/lib/analytics/goatcounter.ts.
ARG NEXT_PUBLIC_GOATCOUNTER_URL=""
ENV NEXT_PUBLIC_GOATCOUNTER_URL=$NEXT_PUBLIC_GOATCOUNTER_URL

# Deploy timestamp, inlined into the client and server bundles. It is the build
# id SSE uses to spot a tab running an earlier deploy's JavaScript
# (src/lib/build-id.ts). Placed last among the NEXT_PUBLIC args so its per-deploy
# churn only busts the build layer (which re-runs each deploy anyway).
ARG NEXT_PUBLIC_BUILD_TIME=""
ENV NEXT_PUBLIC_BUILD_TIME=$NEXT_PUBLIC_BUILD_TIME

# Build Next.js application. The cache mount persists .next/cache (webpack's
# persistent build cache) across builds, cutting warm build times — and keeps
# it out of the image layers (it's build-time-only; the runtime recreates the
# dir if it needs it). Node's default heap is about a quarter of the
# builder's RAM (~2 GB on Fly's builder), and webpack's full source maps
# (`devtool` in next.config.ts) need more than that, so size it from RAM.
RUN --mount=type=cache,id=next-cache,target=/app/.next/cache \
    NODE_OPTIONS=--max-old-space-size-percentage=75 pnpm build

# `output: "standalone"` emitted a traced, minimal node_modules into
# .next/standalone — the runner ships that instead of the full pruned tree
# (issue #1305). Patch the gaps the trace misses (dynamic requires, next's
# subpath shims, the @lion-reader workspace symlinks), then move it out of
# .next so the runner's .next COPY doesn't pick up a duplicate node_modules.
RUN node scripts/fixup-standalone.mjs && mv .next/standalone /standalone

# Build custom server bundle (compression + Next.js wrapper)
RUN pnpm build:server

# Build worker bundle (single optimized JS file)
RUN pnpm build:worker

# Build Discord bot bundle (single optimized JS file)
RUN pnpm build:discord-bot

# Build migration bundle (single optimized JS file)
RUN pnpm build:migrate

# =============================================================================
# Stage 5: Production runner (minimal image, no pnpm needed)
# =============================================================================
FROM node:26.15.1-alpine3.24 AS runner

WORKDIR /app

# Install bash for startup script and create non-root user
RUN apk add --no-cache bash && \
    addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Set production environment
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# See the global ARG at the top of this file. The runtime server reads it to
# allow the CDN origin in the CSP (src/server/http/csp.ts).
ARG ASSET_PREFIX
ENV ASSET_PREFIX=$ASSET_PREFIX

# See the global ARGs at the top of this file.
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_CONTACT_EMAIL
ARG NEXT_PUBLIC_FEEDBACK_FORM_URL
ARG NEXT_PUBLIC_DISCORD_SERVER_URL
ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_CONTACT_EMAIL=$NEXT_PUBLIC_CONTACT_EMAIL \
    NEXT_PUBLIC_FEEDBACK_FORM_URL=$NEXT_PUBLIC_FEEDBACK_FORM_URL \
    NEXT_PUBLIC_DISCORD_SERVER_URL=$NEXT_PUBLIC_DISCORD_SERVER_URL

# Copy necessary files for running the app
COPY --from=builder /app/public ./public
COPY --from=builder /app/package.json ./package.json

# Copy the traced standalone node_modules (a fraction of the full tree; see
# the fixup-standalone step in the builder). dist/server.js keeps `next`
# external and resolves it from here; the worker/discord bundles only need
# their few runtime externals (argon2, @lion-reader/*),
# which the Next server graph also uses, so the trace covers them. mammoth,
# which the .docx converter loads inside a worker thread at runtime, isn't
# traced; fixup-standalone copies it in.
COPY --from=builder /standalone/node_modules ./node_modules

# The native modules: node_modules/@lion-reader/{sanitizer,readability,feed-parser,markdown,speech-encoder}
# are pnpm workspace symlinks into these directories, so they must exist in the
# runner.
COPY --from=builder /app/native/sanitizer/package.json ./native/sanitizer/package.json
COPY --from=builder /app/native/sanitizer/index.js ./native/sanitizer/index.js
COPY --from=builder /app/native/sanitizer/index.d.ts ./native/sanitizer/index.d.ts
COPY --from=builder /app/native/sanitizer/sanitizer.node ./native/sanitizer/sanitizer.node
COPY --from=builder /app/native/readability/package.json ./native/readability/package.json
COPY --from=builder /app/native/readability/index.js ./native/readability/index.js
COPY --from=builder /app/native/readability/index.d.ts ./native/readability/index.d.ts
COPY --from=builder /app/native/readability/readability.node ./native/readability/readability.node
COPY --from=builder /app/native/feed-parser/package.json ./native/feed-parser/package.json
COPY --from=builder /app/native/feed-parser/index.js ./native/feed-parser/index.js
COPY --from=builder /app/native/feed-parser/index.d.ts ./native/feed-parser/index.d.ts
COPY --from=builder /app/native/feed-parser/feed-parser.node ./native/feed-parser/feed-parser.node
COPY --from=builder /app/native/markdown/package.json ./native/markdown/package.json
COPY --from=builder /app/native/markdown/index.js ./native/markdown/index.js
COPY --from=builder /app/native/markdown/index.d.ts ./native/markdown/index.d.ts
COPY --from=builder /app/native/markdown/markdown.node ./native/markdown/markdown.node
COPY --from=builder /app/native/speech-encoder/package.json ./native/speech-encoder/package.json
COPY --from=builder /app/native/speech-encoder/index.js ./native/speech-encoder/index.js
COPY --from=builder /app/native/speech-encoder/index.d.ts ./native/speech-encoder/index.d.ts
COPY --from=builder /app/native/speech-encoder/speech-encoder.node ./native/speech-encoder/speech-encoder.node

# The PDF converter is an executable the app spawns, not a module: nothing
# imports it, so the builder never needs it.
COPY --from=native-builder /app/native/pdf/lion-reader-pdf ./native/pdf/lion-reader-pdf

# Copy built Next.js app
COPY --from=builder --chown=nextjs:nodejs /app/.next ./.next

# Copy migrations (SQL files needed at runtime)
COPY --from=builder --chown=nextjs:nodejs /app/migrations ./migrations

# Copy bundled scripts (no longer need tsx, tsconfig, or src/)
COPY --from=builder /app/dist/server.js ./dist/server.js
COPY --from=builder /app/dist/worker.js ./dist/worker.js
COPY --from=builder /app/dist/migrate.js ./dist/migrate.js
COPY --from=builder /app/dist/discord-bot.js ./dist/discord-bot.js
# Marks the bundles as CommonJS so Node doesn't read them as ESM under the
# repo's root "type": "module" (see scripts/dist-cjs-marker.mjs).
COPY --from=builder /app/dist/package.json ./dist/package.json

# Copy startup script
COPY --from=builder /app/scripts/start-all.sh ./scripts/start-all.sh
RUN chmod +x scripts/start-all.sh

# =============================================================================
# Build provenance — stamped LAST, in the final layer, so it never busts an
# earlier cached layer.
# =============================================================================
# GIT_COMMIT_SHA (surfaced in the outgoing User-Agent) and BUILD_TIME are baked
# into the image as real runtime env vars here, AFTER every COPY. Nothing below
# depends on them, so a per-deploy value only rebuilds this trivial ENV layer —
# every earlier layer stays cached — yet the values live *in the image* instead
# of relying on a fragile per-deploy `flyctl deploy --env`. Being real env vars
# (not an esbuild build-time inline), all three process groups (app / worker /
# discord) read them from the environment at runtime. Unset in a bare
# `docker build` (the User-Agent then omits the SHA suffix). CI passes them via
# `flyctl deploy --build-arg` (see .github/workflows/deploy.yml).
ARG GIT_COMMIT_SHA=""
ENV GIT_COMMIT_SHA=$GIT_COMMIT_SHA
ARG BUILD_TIME=""
ENV BUILD_TIME=$BUILD_TIME

# No next.config.js in the image: dist/server.js hands next() the resolved
# build-time config from .next/required-server-files.json (the standalone
# mechanism) — the traced node_modules doesn't include the runtime
# config-loading machinery. See scripts/server.ts.

# Switch to non-root user
USER nextjs

# Expose the port
EXPOSE 3000

# Start both API server and background worker
CMD ["./scripts/start-all.sh"]
