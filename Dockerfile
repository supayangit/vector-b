FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        fontconfig \
        fonts-liberation \
        fonts-dejavu-core \
        fonts-noto-core \
    && fc-cache -f \
    && test -s /etc/fonts/fonts.conf \
    && fc-match Arial \
    && fc-match Georgia \
    && fc-match 'Times New Roman' \
    && fc-match ':lang=bn' \
    && rm -rf /var/lib/apt/lists/*

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@11.15.1 --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
RUN pnpm install --prod --frozen-lockfile

COPY . .
RUN mkdir -p uploads/raw uploads/hls uploads/posters

EXPOSE 5000
CMD ["pnpm", "start"]
