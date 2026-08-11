# StudyForge Generation Core

This package contains the runtime-neutral values shared by StudyForge clients
and the generation Worker: generation policy, structured Zod schemas, source
safety/readability helpers, and safe LLM JSON parsing.

It intentionally does not depend on Expo, React Native, SQLite, navigation,
provider SDKs, Cloudflare APIs, or Worker handlers. Consumers import only the
explicit `policy`, `contracts`, `source`, and `json` subpaths.
