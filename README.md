# StudyForge

StudyForge turns study material into interactive guides, flashcards, quizzes,
code labs, and reference content. Its generation system validates source
material, routes bounded requests to model providers, and returns schema-valid
results to the mobile application.

## Code organization

- `packages/generation-core` — runtime-neutral generation policy, Zod schemas,
  source helpers, and JSON parsing utilities.
- `services/generation-worker` — Cloudflare Worker entry point and local
  Express development substitute.

## License

Copyright © 2026 Cody Holm. All rights reserved.

No license is granted to copy, modify, distribute, sublicense, publish, or create derivative works from this code or other repository contents.
