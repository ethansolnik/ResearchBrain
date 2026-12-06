# Research Brain

[![check](https://github.com/ethansolnik/ResearchBrain/actions/workflows/check.yml/badge.svg)](https://github.com/ethansolnik/ResearchBrain/actions/workflows/check.yml)

Search and reading tool for QUANTT's library of quant papers, books and course notes. Ask a question, get verbatim quotes with page numbers, click one and the PDF opens on that page. Also runs an MCP server so agents can search the library with the same citations.

The library is 768 documents (392 papers and books, 376 course notes), about 27k pages and 49k passages.

![Passage map](docs/map.png)

The passage map: every passage in the library placed by its embedding and colored by topic.

One Cloudflare Worker:

- Hybrid search: Vectorize (Qwen3-Embedding-0.6B, 1024-d) and D1 FTS5 in parallel, merged with reciprocal rank fusion, max two passages per paper.
- Quotes: every candidate sentence window in a hit is embedded in one batch and the closest to the question is returned, so quotes are always the source's own words.
- Reader: PDF.js over PDFs in R2.
- Passage map (Embedding Atlas), concept/citation graph (Sigma), 3D embedding view.
- MCP server with 12 tools (`search`, `keyword_search`, `read_pages`, `page_image`, `get_paper`, `related_papers`, ...). `page_image` renders a page with PDFium compiled to WASM, for tables and equations.
- Everything is behind Cloudflare Access; the Worker verifies the Access JWT before serving `/mcp`.

```
worker/index.ts   API, hybrid search, admin jobs
worker/mcp.ts     MCP server
worker/render.ts  page rendering (PDFium WASM)
worker/access.ts  Access JWT check
src/              front end
tools/            builds the D1 import, PDF upload, map and graph data
```

The index itself (PDF extraction, chunking, embeddings) comes from a separate private pipeline.

## Deploying

```bash
npm install
npx wrangler d1 create brain-db        # id goes in wrangler.jsonc
npx wrangler vectorize create brain-q3 --dimensions=1024 --metric=cosine
npx wrangler r2 bucket create brain-pdfs
python tools/export_d1.py <index-dir> d1.sql
npx wrangler d1 execute brain-db --remote --file d1.sql -y
python tools/upload_pdfs.py <index-dir>
npm run deploy
npx wrangler secret put ADMIN_EMAILS
```

Set your domain and Access team/audience in `wrangler.jsonc`. The papers and anything derived from them aren't included (copyright).
