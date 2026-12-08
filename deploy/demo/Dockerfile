# The hosted read-only demo of Readnest (T-0068; SECURITY.md, "Demo mode"). Build from the repository root:
#   docker build -f deploy/demo/Dockerfile -t readnest-demo .
# The library is made at build time from the books in deploy/demo/books/ (or, when that folder has none, the three sample books of
# the test corpus), imported by the real app. No secret is in the image: the four READNEST_DEMO_* settings come from the host.
FROM node:24-bookworm-slim

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

COPY web/package.json web/package-lock.json web/
RUN npm --prefix web ci --no-audit --no-fund

COPY web web
# Development packages stay: Next.js reads next.config.ts at start, and that has not been tried without them.
RUN npm --prefix web run build

COPY deploy/demo deploy/demo
# Seed the library: the owner's books if there is any EPUB, PDF or TXT (any case), else the sample books. Readnest runs in its ordinary local mode for this.
RUN set -eu; \
    if find deploy/demo/books -maxdepth 1 -type f \( -iname '*.epub' -o -iname '*.pdf' -o -iname '*.txt' \) | grep -q .; then src=deploy/demo/books; \
    else src="web/tests/fixtures/txt/the-quiet-tide.txt web/tests/fixtures/epub/the-lantern-walk.epub web/tests/fixtures/pdf/the-river-notebook.pdf"; fi; \
    node deploy/demo/seed.ts /data $src; \
    rm -rf web/tests deploy/demo/books; \
    chown -R node:node /data web/.next

USER node
ENV NODE_ENV=production READNEST_DATA_DIR=/data READNEST_DEMO=1
# Render sets PORT (10000 by default); demo mode listens on 0.0.0.0:$PORT.
EXPOSE 10000
CMD ["node", "web/server.ts", "--no-open"]
