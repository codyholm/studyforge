# StudyForge

StudyForge turns notes, documents, and web sources into interactive courses with
guided study, flashcards, quizzes, code labs, and reference content.

[![CI](https://github.com/codyholm/studyforge/actions/workflows/ci.yml/badge.svg)](https://github.com/codyholm/studyforge/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22%20%7C%2024-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)

The mobile app lets users choose their sources, review the proposed outline, and
then build the course. This repository contains the shared generation code and
Cloudflare service behind that workflow. The React Native app is maintained
separately.

## System Architecture

```mermaid
flowchart LR
    Material["Topic · Notes · Files · URLs"] --> App["StudyForge mobile app"]
    App <-->|"Generation requests<br/>Structured results"| Service["Cloudflare generation service"]
    Service <-->|"Research · Analysis<br/>Course generation"| Models["AI providers"]
    App --> Course["Interactive course"]
```

The mobile app handles source and outline review, coordinates each generation
step, and stores finished courses. The Cloudflare service checks web sources,
sends requests to AI providers, applies usage limits, and handles retries. Both
sides use the same course format and validation rules.

## Generation Pipeline

```mermaid
flowchart TB
    Input["Topic · Study style<br/>Notes · Files · URLs"]
    Research["1 · Research · Optional<br/>Overview · Themes · Sources"]
    Sources["Verify and approve<br/>the source set"]
    Analysis["2 · Analysis<br/>Outline · Competencies · Estimates"]
    Review["Review the outline<br/>Add final guidance"]
    Generation["3 · Generation<br/>Sections · Flashcards · Quizzes"]
    Course["Validate and save<br/>the complete course"]

    Input --> Research --> Sources --> Analysis --> Review --> Generation --> Course
```

The AI work has three phases. Users approve the sources after Research and the
course outline after Analysis.

| Phase | What happens |
|-------|--------------|
| Research | When enabled, StudyForge searches for supporting material and prepares an overview, themes, and candidate sources. It checks provided and discovered URLs before the user chooses the final source set. |
| Analysis | StudyForge extracts and prepares the approved material. One AI request creates the course outline, competencies, source coverage, and size estimates for the user to review. |
| Generation | StudyForge builds one section, flashcard group, or quiz batch at a time. Each part uses its assigned sources and is checked and saved before the complete course is assembled. |

A researched course uses one research operation, one analysis call, and one
generation call for each planned section, flashcard group, and quiz batch.

## Key Design Choices

- Users approve both the source set and course outline before content generation
  begins.
- Web sources are checked before they can influence a course.
- Courses are generated and saved in smaller parts, so interrupted work can
  resume without starting over.
- A shared course format keeps generated content consistent across AI providers.
- Hosted provider keys stay off the device. BYOK requests use the same
  generation and validation path.

## Tech Stack

- **Core:** TypeScript 5.9, Node.js 22 and 24, npm workspaces
- **Cloud:** Cloudflare Workers and SQLite-backed Durable Objects
- **AI:** Vercel AI SDK, Zod, and JSON Schema
- **Tooling:** Vitest, ESLint, Wrangler, and GitHub Actions

## Repository Scope

This repository contains the shared course-generation package and Cloudflare
service. The React Native app uses both but is maintained separately.

## Code Organization

- [`packages/generation-core`](packages/generation-core) — shared course formats,
  source rules, generation limits, and JSON validation
- [`services/generation-worker`](services/generation-worker) — research, source
  checks, AI requests, usage limits, retries, and local development support

## Development

The workspace requires Node.js 22 or 24.

```bash
npm ci
npm run lint
npm run build
npm test
npm run dry-run --workspace @studyforge/generation-worker
```

The test suite covers source checks, generation, usage limits, retries, and
Cloudflare Worker behavior.

For local credentials, Cloudflare bindings, and Worker-specific commands, see
[`services/generation-worker/README.md`](services/generation-worker/README.md).

## Copyright and Use

Copyright © 2026 Cody Holm. All rights reserved.

No license is granted to copy, modify, distribute, sublicense, publish, or create derivative works from this code or other repository contents.
