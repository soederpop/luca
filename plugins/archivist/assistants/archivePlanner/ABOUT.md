# Archive Planner

Scopes Internet Archive downloads. Give it a request — domains, a period, file types, keywords to match or avoid — and it returns a plan: one ready-to-run query per scope, each with a measured size, the method to run it with, and the caveats.

It does not download by default. It sizes the query, checks that keyword filters land on the URLs you meant, and hands back arguments you can paste. Ask it to start the run and it will.

## When to use it

- "Get everything from these domains between 2003 and 2009."
- "Only the PDFs and documents, not the HTML."
- "Every version of their pricing page, not just one capture."
- "Pages mentioning *tariffs*, not every page on the site."

For an archive **item** (a book, a recording, a collection) rather than a web capture, the same feature covers it — but the searcher assistant is the one built for browsing those.

## What it produces

A restated scope, the run specs with the size it measured for each, the method to use (`waybackCaptures` to look first, `waybackDownload` to fetch the bytes), and what it did not check. JSON when you ask for machine-readable output.

## Routing

`assistants/options.yml` can route it to any model provider (see the commented `archivePlanner:` entry there). Without one it uses the default provider.

## Tools

The Internet Archive feature (`features/internetArchive.ts`), attached through `use` in `tools.ts`: `waybackSize`, `waybackCaptures`, `waybackClosest`, `waybackRead`, `waybackDownload`, `waybackRuns`, `archivePacing`, plus the archive.org item tools.
