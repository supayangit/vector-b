FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        fontconfig \
    && rm -rf /var/lib/apt/lists/*

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@11.15.1 --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
RUN pnpm install --prod --frozen-lockfile

COPY . .
ENV FONTCONFIG_FILE="/app/assets/fonts/fonts.conf"
ENV FONTCONFIG_PATH="/app/assets/fonts"
RUN fc-cache -f /app/assets/fonts \
    && fc-match "Noto Serif" \
    && fc-match "Noto Serif Bengali" \
    && fc-match "Noto Sans" \
    && fc-match "Noto Sans Bengali" \
    && mkdir -p uploads/raw uploads/hls uploads/posters

EXPOSE 5000
CMD ["pnpm", "start"]
