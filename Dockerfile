# Hugging Face Docker Space image for GradeM8.
#
# Mirrors the Vercel build (same commands as vercel.json / CI: pnpm install --frozen-lockfile
# then pnpm build) so a Space failure reproduces locally. BUILD_TARGET=space makes
# next.config.mjs emit `output: "standalone"`, so the runtime stage ships only the traced
# server bundle. No app secrets are baked into the image: they are Space secrets injected
# at runtime.
#
# The Space frontmatter in README.md declares `app_port: 7860`, which must stay equal to
# ENV PORT / EXPOSE below (tests/space-deployment.test.ts enforces the pairing).

FROM node:22-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Next.js telemetry is not wanted in a build container.
ENV NEXT_TELEMETRY_DISABLED=1
# Switches next.config.mjs to `output: "standalone"` for this image only.
ENV BUILD_TARGET=space
RUN corepack enable && corepack prepare pnpm@10.22.0 --activate

WORKDIR /app

# Lockfile + manifest first so dependency layers cache across source edits.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
# BUILD_TARGET=space enables `output: "standalone"` in next.config.mjs for this image only.
RUN pnpm build


FROM node:22-slim AS runner

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=7860
# Required: the standalone server only binds 0.0.0.0 when HOSTNAME says so.
ENV HOSTNAME=0.0.0.0

# Spaces runs the container as UID 1000, so the app is owned by `user`.
RUN useradd --create-home --uid 1000 user

WORKDIR /home/user/app

COPY --from=builder --chown=user:user /app/.next/standalone ./
COPY --from=builder --chown=user:user /app/.next/static ./.next/static

USER user

EXPOSE 7860

CMD ["node", "server.js"]
