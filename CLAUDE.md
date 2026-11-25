# CLAUDE.md — Pulsely project instructions

This repository rebuilds **Pulsely**, the running system from Vijay Joshi's
*Backend Engineering From First Principles*, **one chapter at a time**, in the
book's order. The point is to reproduce the learning journey, not to ship the
final app quickly.

## Resume protocol (do this first, every session)

1. Read this file.
2. Read `ROADMAP.md` (the chapter-by-chapter plan).
3. Read `PROGRESS.md` (what is done, the current chapter, open issues).
4. Run `git status && git log --oneline -15 && git tag -l 'chapter-*'`.
5. Resume from the last verified checkpoint (the newest `chapter-XX` tag plus
   anything `PROGRESS.md` says is in flight). Never trust conversation memory
   over these files.

## Source of truth

- Book Markdown: `references/handbook/docs/` (CC BY-NC-SA 4.0, © Vijay Joshi).
  Chapter files are named `chNN-*.md`; the Pulsely brief is
  `references/handbook/docs/projects/pulsely/README.md`; lab setup is
  `references/handbook/docs/appendices/appendix-a-lab-setup.md`.
- The PDF lives outside the repo at `~/Downloads/Backend_Engineering_Handbook.pdf`
  (same content as the Markdown).
- The book wins over `ROADMAP.md`; `ROADMAP.md` wins over memory. Where the book
  is silent, make a decision and record it as a **Deviation / Decision** in the
  chapter doc (and an ADR if it is architectural).

## Per-chapter workflow (Definition of Done)

1. **Read** the whole chapter file (all nine beats + exercises).
2. **Analyze**: what it teaches, what exists, what changes, what stays deferred.
3. **Implement** the chapter's Pulsely increment and exercises. Runnable code, no
   TODO placeholders for the current chapter. Keep earlier features working
   unless the book says to refactor.
4. **Test** for real (unit/integration/experiments/measurements). Record actual
   output. Never fabricate numbers.
5. **Document** in `docs/chapters/chapter-NN.md` using
   `docs/chapters/_TEMPLATE.md`. ADRs go in `docs/adr/`.
6. **Update** `PROGRESS.md` (and `ROADMAP.md` if the plan changed).
7. **Commit** `chapter-NN: <summary>` and **tag** `chapter-NN`.

## Hard rules

- **No forward-borrowing of technology.** Do not use Express before Ch 13,
  NestJS before Ch 14, Redis before Ch 21, Kafka before Ch 27, etc. Exception:
  when a chapter's own exercise explicitly calls for a tool (the book sometimes
  does), use it and note it as "borrowed on credit" in the chapter doc.
- Keep intentionally naive implementations when they teach (e.g. v0 has no
  audit trail and double-bookable slots until the chapters that fix them).
- **Synthetic data only.** No real patient data, ever. Fake names, fake MRNs.
- **Never commit secrets.** The only credentials in the repo are the book's
  public Appendix A lab ones (`pulsely` / `devpassword`) for containers bound to
  `127.0.0.1`; they may appear in lab compose files, `.env.example`, lab scripts,
  test defaults and docs. Nothing else credential-like (keys, tokens, real
  passwords, generated certs) is ever committed.
- Do not create real cloud resources (AWS etc.) or call paid APIs without the
  user's explicit authorization. Prepare IaC/config locally and validate offline.
- Do not run destructive operations outside this repo.

## Environment notes (macOS, Apple M3, 8 cores, 16 GB)

- Node v26, npm 11, Java 25, Python 3.13, Docker Desktop (start it with
  `open -a Docker` when a chapter first needs containers).
- No passwordless sudo → anything needing root (tcpdump on lo0, `tc/netem`,
  `strace`) runs **inside a Linux container** instead.
- Linux-only observability (`/proc/<pid>/status`, `ss`, `strace`) has macOS
  equivalents (`ps -o rss`, `lsof -p`, `netstat -an`) or runs in a container.
  Record which one was used in the chapter doc.
- Load generators: start with small hand-written Node scripts in `scripts/`;
  install `k6` (brew) when the book's chapter specifically needs an
  open-model generator (Ch 30).

## Conventions

- TypeScript, ESM (`"type": "module"`), `strict`. Run TS with `tsx`, test with
  `vitest` (Appendix A toolchain). Runtime libraries are added only in the
  chapter that introduces them.
- Commits: `chapter-NN: <imperative summary>`; tags: `chapter-NN`.
- Chapter docs: `docs/chapters/chapter-NN.md`. ADRs: `docs/adr/ADR-<id>-<slug>.md`
  using the book's numbering (e.g. ADR-002, ADR-008, ADR-011) and the template
  Context → Decision → Alternatives → Consequences → Status.
- Experiments that produce measurements save raw output under
  `docs/chapters/evidence/chapter-NN/` so results are inspectable. Before
  committing, scrub the local username/home path:
  `grep -rl "$USER" docs/chapters/evidence | xargs sed -i '' -e "s#/Users/$USER#/Users/<user>#g" -e "s/$USER/<user>/g"`.
